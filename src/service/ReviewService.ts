import { Client } from '@elastic/elasticsearch'
import mongoose, { InferSchemaType, PipelineStage } from 'mongoose'
import { isEmptyObject } from '../common/ObjectTool.js'
import {
	GetReviewLogListRequestDto,
	RejectReviewVideoRequestDto,
	ReviewLogItemDto,
	ReviewLogListResponseDto,
	ReviewSimpleResponseDto,
	ReviewVideoByIdRequestDto,
	ReviewVideoClaimResponseDto,
	ReviewVideoHighlightListResponseDto,
	ReviewVideoItemDto,
} from '../controller/ReviewControllerDto.js'
import {
	deleteOneDataFromMongoDB,
	findOneAndUpdateWithOperators4MongoDB,
	insertData2MongoDB,
	selectDataByAggregateFromMongoDB,
	selectDataFromMongoDB,
} from '../dbPool/DbClusterPool.js'
import { OrderByType, QueryType, SelectType } from '../dbPool/DbClusterPoolTypes.js'
import { ReviewLogSchema } from '../dbPool/schema/ReviewLogSchema.js'
import { UserInfoSchema } from '../dbPool/schema/UserSchema.js'
import { RemovedVideoSchema, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { deleteDataFromElasticsearchCluster } from '../elasticsearchPool/ElasticsearchClusterPool.js'
import { VideoDocument } from '../elasticsearchPool/template/VideoDocument.js'
import { logging } from './loggingService.js'
import { checkUserTokenService, getUserUuid } from './UserService.js'

type VideoDoc = InferSchemaType<typeof VideoSchema.schemaInstance>
type RemovedVideoDoc = InferSchemaType<typeof RemovedVideoSchema.schemaInstance>
type ReviewLogDoc = InferSchemaType<typeof ReviewLogSchema.schemaInstance>
type UserInfoDoc = InferSchemaType<typeof UserInfoSchema.schemaInstance>

const REVIEW_CLAIM_UNSET = {
	reviewClaimedByUid: 1,
	reviewClaimedByUUID: 1,
	reviewClaimedAt: 1,
} as const

const VIDEO_POOL_UNCLAIMED_MATCH = {
	pendingReview: true,
	reviewHighlighted: { $ne: true },
	reviewClaimedByUid: { $exists: false },
}

const isMongoDuplicateKeyError = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') {
		return false
	}
	const code = (error as { code?: number }).code
	return code === 11000
}

/**
 * 写入审核操作日志
 * @param targetType 对象类型
 * @param targetId 对象 ID
 * @param action 动作
 * @param reviewerUid 操作者 UID
 * @param reviewerUUID 操作者 UUID
 * @param extra 附加信息
 */
export const writeReviewLogService = async (
	targetType: string,
	targetId: string,
	action: string,
	reviewerUid: number,
	reviewerUUID: string,
	extra?: Record<string, unknown>,
): Promise<void> => {
	try {
		const now = Date.now()
		const logDoc: ReviewLogDoc = {
			targetType,
			targetId,
			action,
			reviewerUid,
			reviewerUUID,
			extra,
			editDateTime: now,
		}
		await insertData2MongoDB(logDoc, ReviewLogSchema.schemaInstance, ReviewLogSchema.collectionName)
	} catch (error) {
		logging('ERROR', '写入审核日志失败', error, { targetType, targetId, action, reviewerUid })
	}
}

const mapVideoToReviewItem = (video: VideoDoc, uploader?: string): ReviewVideoItemDto => ({
	videoId: video.videoId,
	title: video.title,
	image: video.image,
	uploadDate: video.uploadDate,
	watchedCount: video.watchedCount,
	uploader,
	uploaderId: video.uploaderId,
	duration: video.duration,
	description: video.description,
	videoPart: video.videoPart as ReviewVideoItemDto['videoPart'],
	reviewClaimedByUid: video.reviewClaimedByUid ?? undefined,
	reviewClaimedAt: video.reviewClaimedAt ?? undefined,
	reviewHighlighted: video.reviewHighlighted === true,
	reviewHighlightedByUid: video.reviewHighlightedByUid ?? undefined,
	reviewHighlightedAt: video.reviewHighlightedAt ?? undefined,
})

const getUploaderNameByUid = async (uploaderId: number): Promise<string | undefined> => {
	try {
		const { collectionName, schemaInstance } = UserInfoSchema
		type UserInfo = InferSchemaType<typeof schemaInstance>
		const where: QueryType<UserInfo> = { uid: uploaderId }
		const select: SelectType<UserInfo> = { userNickname: 1, username: 1 }
		const result = await selectDataFromMongoDB<UserInfo>(where, select, schemaInstance, collectionName)
		const info = result.result?.[0] as UserInfoDoc | undefined
		if (!info) {
			return undefined
		}
		return info.userNickname ?? info.username
	} catch {
		return undefined
	}
}

/**
 * 校验管理员并解析 UUID
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 校验结果与 UUID
 */
const assertAdminSession = async (
	adminUid: number,
	adminToken: string,
): Promise<{ success: true, uuid: string } | { success: false, message: string }> => {
	if (!(await checkUserTokenService(adminUid, adminToken)).success) {
		return { success: false, message: '用户校验未通过' }
	}
	const uuid = await getUserUuid(adminUid)
	if (!uuid) {
		return { success: false, message: 'UUID 不存在' }
	}
	return { success: true, uuid }
}

/**
 * 随机领取一条待审视频
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果；池空时 video 为 null
 */
export const claimReviewVideoService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewVideoClaimResponseDto> => {
	try {
		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `领取视频失败，${session.message}`, video: null }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const maxRetry = 5

		for (let i = 0; i < maxRetry; i++) {
			const pipeline: PipelineStage[] = [
				{ $match: VIDEO_POOL_UNCLAIMED_MATCH },
				{ $sample: { size: 1 } },
			]
			const sampleResult = await selectDataByAggregateFromMongoDB<VideoDoc>(schemaInstance, collectionName, pipeline)
			const candidate = sampleResult.result?.[0]
			if (!sampleResult.success || !candidate) {
				return { success: true, message: '审核池为空', video: null }
			}

			const now = Date.now()
			try {
				const candidateId = (candidate as VideoDoc & { _id: unknown })._id
				const updated = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
					{
						_id: candidateId,
						pendingReview: true,
						reviewHighlighted: { $ne: true },
						reviewClaimedByUid: { $exists: false },
					},
					{
						$set: {
							reviewClaimedByUid: adminUid,
							reviewClaimedByUUID: session.uuid,
							reviewClaimedAt: now,
							editDateTime: now,
						},
					},
					schemaInstance,
					collectionName,
					{ preserveError: true },
				)

				if (!updated.success || !updated.result) {
					continue
				}

				await writeReviewLogService('video', String(updated.result.videoId), 'claim', adminUid, session.uuid)
				const uploader = await getUploaderNameByUid(updated.result.uploaderId)
				return {
					success: true,
					message: '领取视频成功',
					video: mapVideoToReviewItem(updated.result, uploader),
				}
			} catch (error) {
				if (isMongoDuplicateKeyError(error)) {
					return { success: false, message: '领取视频失败，已持有一条待审视频', video: null }
				}
				throw error
			}
		}

		return { success: false, message: '领取视频失败，请重试', video: null }
	} catch (error) {
		logging('ERROR', '随机领取待审视频时出错', error, { adminUid })
		return { success: false, message: '领取视频时出错', video: null }
	}
}

/**
 * 指定 ID 领取一条待审视频
 * @param request 含 videoId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewVideoByIdService = async (
	request: ReviewVideoByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewVideoClaimResponseDto> => {
	try {
		if (!request.videoId || typeof request.videoId !== 'number' || request.videoId < 0) {
			return { success: false, message: '指定领取失败，参数不合法', video: null }
		}

		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `指定领取失败，${session.message}`, video: null }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const now = Date.now()

		try {
			const updated = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
				{
					videoId: request.videoId,
					pendingReview: true,
					reviewHighlighted: { $ne: true },
					reviewClaimedByUid: { $exists: false },
				},
				{
					$set: {
						reviewClaimedByUid: adminUid,
						reviewClaimedByUUID: session.uuid,
						reviewClaimedAt: now,
						editDateTime: now,
					},
				},
				schemaInstance,
				collectionName,
				{ preserveError: true },
			)

			if (!updated.success || !updated.result) {
				return { success: false, message: '指定领取失败，视频不存在、非待审、已领取或已高亮', video: null }
			}

			await writeReviewLogService('video', String(updated.result.videoId), 'claim_by_id', adminUid, session.uuid)
			const uploader = await getUploaderNameByUid(updated.result.uploaderId)
			return {
				success: true,
				message: '指定领取视频成功',
				video: mapVideoToReviewItem(updated.result, uploader),
			}
		} catch (error) {
			if (isMongoDuplicateKeyError(error)) {
				return { success: false, message: '指定领取失败，已持有一条待审视频', video: null }
			}
			throw error
		}
	} catch (error) {
		logging('ERROR', '指定领取待审视频时出错', error, { adminUid, videoId: request.videoId })
		return { success: false, message: '指定领取视频时出错', video: null }
	}
}

/**
 * 退回已领取的待审视频到普通池
 * @param request 含 videoId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const releaseReviewVideoService = async (
	request: ReviewVideoByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.videoId || typeof request.videoId !== 'number' || request.videoId < 0) {
			return { success: false, message: '退回失败，参数不合法' }
		}

		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `退回失败，${session.message}` }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const now = Date.now()
		const updated = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
			{
				videoId: request.videoId,
				pendingReview: true,
				reviewClaimedByUid: adminUid,
			},
			{
				$unset: REVIEW_CLAIM_UNSET,
				$set: { editDateTime: now },
			},
			schemaInstance,
			collectionName,
		)

		if (!updated.success || !updated.result) {
			return { success: false, message: '退回失败，仅领取人可退回本人手中的待审视频' }
		}

		await writeReviewLogService('video', String(request.videoId), 'release', adminUid, session.uuid)
		return { success: true, message: '退回普通池成功' }
	} catch (error) {
		logging('ERROR', '退回待审视频时出错', error, { adminUid, videoId: request.videoId })
		return { success: false, message: '退回待审视频时出错' }
	}
}

/**
 * 获取当前管理员已领取的待审视频
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 手中视频；没有则为 null
 */
export const getReviewVideoMineService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewVideoClaimResponseDto> => {
	try {
		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取失败，${session.message}`, video: null }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const where: QueryType<VideoDoc> = {
			pendingReview: true,
			reviewClaimedByUid: adminUid,
		}
		const result = await selectDataFromMongoDB<VideoDoc>(where, {}, schemaInstance, collectionName)
		const video = result.result?.[0]
		if (!result.success || !video) {
			return { success: true, message: '当前未领取视频', video: null }
		}

		const uploader = await getUploaderNameByUid(video.uploaderId)
		return {
			success: true,
			message: '获取已领取视频成功',
			video: mapVideoToReviewItem(video, uploader),
		}
	} catch (error) {
		logging('ERROR', '获取已领取待审视频时出错', error, { adminUid })
		return { success: false, message: '获取已领取视频时出错', video: null }
	}
}

/**
 * 将已领取视频移入高亮池并清除领取
 * @param request 含 videoId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const highlightReviewVideoService = async (
	request: ReviewVideoByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.videoId || typeof request.videoId !== 'number' || request.videoId < 0) {
			return { success: false, message: '高亮失败，参数不合法' }
		}

		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `高亮失败，${session.message}` }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const now = Date.now()
		const updated = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
			{
				videoId: request.videoId,
				pendingReview: true,
				reviewClaimedByUid: adminUid,
				reviewHighlighted: { $ne: true },
			},
			{
				$set: {
					reviewHighlighted: true,
					reviewHighlightedByUid: adminUid,
					reviewHighlightedAt: now,
					editDateTime: now,
				},
				$unset: REVIEW_CLAIM_UNSET,
			},
			schemaInstance,
			collectionName,
		)

		if (!updated.success || !updated.result) {
			return { success: false, message: '高亮失败，仅领取人可将手中条目移入高亮池' }
		}

		await writeReviewLogService('video', String(request.videoId), 'highlight', adminUid, session.uuid)
		return { success: true, message: '移入高亮池成功' }
	} catch (error) {
		logging('ERROR', '高亮待审视频时出错', error, { adminUid, videoId: request.videoId })
		return { success: false, message: '高亮待审视频时出错' }
	}
}

/**
 * 将高亮视频退回普通池（未领取）
 * @param request 含 videoId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const unhighlightReviewVideoService = async (
	request: ReviewVideoByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.videoId || typeof request.videoId !== 'number' || request.videoId < 0) {
			return { success: false, message: '取消高亮失败，参数不合法' }
		}

		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `取消高亮失败，${session.message}` }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const now = Date.now()
		const updated = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
			{
				videoId: request.videoId,
				pendingReview: true,
				reviewHighlighted: true,
			},
			{
				$set: {
					reviewHighlighted: false,
					editDateTime: now,
				},
				$unset: {
					reviewHighlightedByUid: 1,
					reviewHighlightedAt: 1,
					...REVIEW_CLAIM_UNSET,
				},
			},
			schemaInstance,
			collectionName,
		)

		if (!updated.success || !updated.result) {
			return { success: false, message: '取消高亮失败，视频不在高亮待审池' }
		}

		await writeReviewLogService('video', String(request.videoId), 'unhighlight', adminUid, session.uuid)
		return { success: true, message: '已退回普通池' }
	} catch (error) {
		logging('ERROR', '取消高亮待审视频时出错', error, { adminUid, videoId: request.videoId })
		return { success: false, message: '取消高亮时出错' }
	}
}

/**
 * 获取视频高亮审核池列表
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 高亮池列表
 */
export const getReviewVideoHighlightListService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewVideoHighlightListResponseDto> => {
	try {
		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取高亮池失败，${session.message}`, videosCount: 0, videos: [] }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const where: QueryType<VideoDoc> = {
			pendingReview: true,
			reviewHighlighted: true,
		}
		const result = await selectDataFromMongoDB<VideoDoc>(where, {}, schemaInstance, collectionName)
		if (!result.success || !result.result) {
			return { success: false, message: '获取高亮池失败', videosCount: 0, videos: [] }
		}

		const videos: ReviewVideoItemDto[] = []
		for (const video of result.result) {
			const uploader = await getUploaderNameByUid(video.uploaderId)
			videos.push(mapVideoToReviewItem(video, uploader))
		}

		return {
			success: true,
			message: '获取高亮池成功',
			videosCount: videos.length,
			videos,
		}
	} catch (error) {
		logging('ERROR', '获取视频高亮池时出错', error, { adminUid })
		return { success: false, message: '获取高亮池时出错', videosCount: 0, videos: [] }
	}
}

/**
 * 通过待审视频（普通池须本人领取；高亮池任意管理员）
 * @param request 含 videoId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @param esClient Elasticsearch 客户端
 * @param options.requireClaimed 为 true 时强制要求本人已领取（供旧 pending/approved 使用）
 * @returns 操作结果
 */
export const approveReviewVideoService = async (
	request: ReviewVideoByIdRequestDto,
	adminUid: number,
	adminToken: string,
	esClient?: Client,
	options?: { requireClaimed?: boolean },
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.videoId || typeof request.videoId !== 'number' || request.videoId < 0) {
			return { success: false, message: '通过审核失败，参数不合法' }
		}
		if (!esClient || isEmptyObject(esClient)) {
			return { success: false, message: '通过审核失败，搜索服务不可用，请重试' }
		}

		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `通过审核失败，${session.message}` }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const where: QueryType<VideoDoc> = { videoId: request.videoId, pendingReview: true }
		const selected = await selectDataFromMongoDB<VideoDoc>(where, {}, schemaInstance, collectionName)
		const video = selected.result?.[0]
		if (!selected.success || !video) {
			return { success: false, message: '通过审核失败，视频不存在或非待审' }
		}

		const isHighlighted = video.reviewHighlighted === true
		if (options?.requireClaimed || !isHighlighted) {
			if (video.reviewClaimedByUid !== adminUid) {
				return { success: false, message: '通过审核失败，须先领取该视频' }
			}
		}

		const now = Date.now()
		const approveWhere = isHighlighted && !options?.requireClaimed
			? {
				videoId: request.videoId,
				pendingReview: true,
				reviewHighlighted: true,
			}
			: {
				videoId: request.videoId,
				pendingReview: true,
				reviewClaimedByUid: adminUid,
			}

		// 先条件更新 Mongo，避免 ES 成功而 Mongo 失败时留下可搜半状态
		const updated = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
			approveWhere,
			{
				$set: {
					pendingReview: false,
					reviewHighlighted: false,
					editDateTime: now,
				},
				$unset: {
					...REVIEW_CLAIM_UNSET,
					reviewHighlightedByUid: 1,
					reviewHighlightedAt: 1,
				},
			},
			schemaInstance,
			collectionName,
		)

		if (!updated.success || !updated.result) {
			return { success: false, message: '通过审核失败，状态已变更，请重试' }
		}

		const { indexName } = VideoDocument
		const document = {
			title: video.title,
			description: video.description,
			kvid: video.videoId,
			videoCategory: video.videoCategory,
			videoTagList: video.videoTagList,
		}

		try {
			await esClient.index({ index: indexName, id: String(request.videoId), document, refresh: true })
		} catch (error) {
			// ES 失败则回滚 Mongo，保证不落「已过审但不可搜 / 半状态」
			const revertSet: Record<string, unknown> = {
				pendingReview: true,
				reviewHighlighted: video.reviewHighlighted === true,
				editDateTime: Date.now(),
			}
			const revertUnset: Record<string, 1> = {}
			if (typeof video.reviewClaimedByUid === 'number') {
				revertSet.reviewClaimedByUid = video.reviewClaimedByUid
				revertSet.reviewClaimedByUUID = video.reviewClaimedByUUID
				revertSet.reviewClaimedAt = video.reviewClaimedAt
			} else {
				Object.assign(revertUnset, REVIEW_CLAIM_UNSET)
			}
			if (typeof video.reviewHighlightedByUid === 'number') {
				revertSet.reviewHighlightedByUid = video.reviewHighlightedByUid
				revertSet.reviewHighlightedAt = video.reviewHighlightedAt
			} else {
				revertUnset.reviewHighlightedByUid = 1
				revertUnset.reviewHighlightedAt = 1
			}

			try {
				await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
					{ videoId: request.videoId, pendingReview: false },
					{
						$set: revertSet,
						...(Object.keys(revertUnset).length > 0 ? { $unset: revertUnset } : {}),
					},
					schemaInstance,
					collectionName,
				)
			} catch (revertError) {
				logging('ERROR', '通过审核后 ES 失败且 Mongo 回滚失败', revertError, { videoId: request.videoId, adminUid })
			}

			logging('ERROR', '通过审核失败，写入搜索索引失败已回滚', error, { videoId: request.videoId, adminUid })
			return { success: false, message: '通过审核失败，搜索服务异常，请重试' }
		}

		await writeReviewLogService('video', String(request.videoId), 'approve', adminUid, session.uuid)
		return { success: true, message: '通过待审核视频成功' }
	} catch (error) {
		logging('ERROR', '通过待审视频时出错', error, { adminUid, videoId: request.videoId })
		return { success: false, message: '通过待审视频时出错' }
	}
}

/**
 * 审核驳回视频（归档到 removed-video 并删除活文档）
 * @param request 含 videoId 与 reason
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @param esClient Elasticsearch 客户端
 * @returns 操作结果
 */
export const rejectReviewVideoService = async (
	request: RejectReviewVideoRequestDto,
	adminUid: number,
	adminToken: string,
	esClient?: Client,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const reason = typeof request.reason === 'string' ? request.reason.trim() : ''
		if (!request.videoId || typeof request.videoId !== 'number' || request.videoId < 0 || !reason || reason.length > 500) {
			return { success: false, message: '驳回失败，参数不合法或理由为空' }
		}
		if (!esClient || isEmptyObject(esClient)) {
			return { success: false, message: '驳回失败，搜索服务不可用，请重试' }
		}

		const session = await assertAdminSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `驳回失败，${session.message}` }
		}

		const { collectionName, schemaInstance } = VideoSchema
		const where: QueryType<VideoDoc> = { videoId: request.videoId, pendingReview: true }
		const selected = await selectDataFromMongoDB<VideoDoc>(where, {}, schemaInstance, collectionName)
		const video = selected.result?.[0]
		if (!selected.success || !video) {
			return { success: false, message: '驳回失败，视频不存在或非待审' }
		}

		const isHighlighted = video.reviewHighlighted === true
		if (!isHighlighted && video.reviewClaimedByUid !== adminUid) {
			return { success: false, message: '驳回失败，普通池仅领取人可驳回' }
		}

		const now = Date.now()
		const rejectFilter = isHighlighted
			? { videoId: request.videoId, pendingReview: true, reviewHighlighted: true }
			: { videoId: request.videoId, pendingReview: true, reviewClaimedByUid: adminUid }

		const mongoSession = await mongoose.startSession()
		mongoSession.startTransaction()

		try {
			// 条件抢占待审态，避免与并行过审/删除竞态双写
			const taken = await findOneAndUpdateWithOperators4MongoDB<VideoDoc>(
				rejectFilter,
				{ $set: { pendingReview: false, editDateTime: now } },
				schemaInstance,
				collectionName,
				{ session: mongoSession, preserveError: true },
			)
			if (!taken.success || !taken.result) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，状态已变更，请重试' }
			}

			const videoForArchive = { ...taken.result } as VideoDoc & { _id?: unknown }
			delete videoForArchive._id
			const removedDoc: RemovedVideoDoc = {
				...videoForArchive,
				pendingReview: false,
				_operatorUUID_: session.uuid,
				_operatorUid_: adminUid,
				_reviewRejectReason_: reason,
				_reviewRejectedAt_: now,
				_reviewRejectedByUid_: adminUid,
				_reviewRejectedByUUID_: session.uuid,
				editDateTime: now,
			}

			const saveRemoved = await insertData2MongoDB(
				removedDoc,
				RemovedVideoSchema.schemaInstance,
				RemovedVideoSchema.collectionName,
				{ session: mongoSession, preserveError: true },
			)
			if (!saveRemoved.success) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，归档失败' }
			}

			const deleteLive = await deleteOneDataFromMongoDB<VideoDoc>(
				{ videoId: request.videoId },
				schemaInstance,
				collectionName,
				{ session: mongoSession },
			)
			if (!deleteLive.success || !deleteLive.result?.deletedCount) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，删除活文档失败' }
			}

			await mongoSession.commitTransaction()
			mongoSession.endSession()
		} catch (error) {
			if (mongoSession.inTransaction()) {
				await mongoSession.abortTransaction()
			}
			mongoSession.endSession()
			logging('ERROR', '驳回视频事务失败', error, { videoId: request.videoId, adminUid })
			return { success: false, message: '驳回视频时出错' }
		}

		try {
			const { indexName } = VideoDocument
			await deleteDataFromElasticsearchCluster(esClient, indexName, { kvid: request.videoId })
		} catch (error) {
			logging('WARN', '驳回视频后清理 ES 失败（可能本无索引）', error, { videoId: request.videoId })
		}

		await writeReviewLogService('video', String(request.videoId), 'reject', adminUid, session.uuid, { reason })
		return { success: true, message: '驳回视频成功' }
	} catch (error) {
		logging('ERROR', '驳回待审视频时出错', error, { adminUid, videoId: request.videoId })
		return { success: false, message: '驳回待审视频时出错' }
	}
}

const mapReviewLogItem = (doc: ReviewLogDoc & { _id?: unknown }): ReviewLogItemDto => ({
	logId: String(doc._id),
	targetType: doc.targetType,
	targetId: doc.targetId,
	action: doc.action,
	reviewerUid: doc.reviewerUid,
	reviewerUUID: doc.reviewerUUID,
	extra: doc.extra && typeof doc.extra === 'object' ? doc.extra as Record<string, unknown> : undefined,
	editDateTime: doc.editDateTime,
})

/**
 * 分页查询审核操作日志
 * @param request 筛选与分页参数
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 日志列表
 */
export const listReviewLogService = async (
	request: GetReviewLogListRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewLogListResponseDto> => {
	try {
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '获取审核日志失败，用户校验未通过', logsCount: 0, logs: [] }
		}

		const where: QueryType<ReviewLogDoc> = {}
		if (request.targetType?.trim()) {
			where.targetType = request.targetType.trim()
		}
		if (request.targetId?.trim()) {
			where.targetId = request.targetId.trim()
		}

		const page = request.page && request.page > 0 ? request.page : 1
		const pageSize = request.pageSize && request.pageSize > 0 ? Math.min(request.pageSize, 100) : 50
		const sort: OrderByType<ReviewLogDoc> = { editDateTime: -1 }

		const result = await selectDataFromMongoDB<ReviewLogDoc>(
			where,
			{},
			ReviewLogSchema.schemaInstance,
			ReviewLogSchema.collectionName,
			undefined,
			sort,
			{ page, pageSize },
		)
		if (!result.success || !result.result) {
			return { success: false, message: '获取审核日志失败', logsCount: 0, logs: [] }
		}

		const logs = result.result.map(item => mapReviewLogItem(item as ReviewLogDoc & { _id?: unknown }))
		return { success: true, message: '获取审核日志成功', logsCount: logs.length, logs }
	} catch (error) {
		logging('ERROR', '获取审核日志失败', error, { adminUid, request })
		return { success: false, message: '获取审核日志时出错', logsCount: 0, logs: [] }
	}
}
