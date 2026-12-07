import mongoose, { InferSchemaType } from 'mongoose'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import {
	CreateReviewAppealRequestDto,
	RejectReviewAppealRequestDto,
	ReviewAppealByIdRequestDto,
	ReviewAppealClaimResponseDto,
	ReviewAppealItemDto,
	ReviewAppealListResponseDto,
	ReviewAppealStatus,
	ReviewAppealTargetType,
	ReviewRejectedContentItemDto,
	ReviewRejectedContentListResponseDto,
	ReviewSimpleResponseDto,
} from '../controller/ReviewControllerDto.js'
import {
	deleteOneDataFromMongoDB,
	findOneAndUpdateWithOperators4MongoDB,
	insertData2MongoDB,
	selectDataByAggregateFromMongoDB,
	selectDataFromMongoDB,
} from '../dbPool/DbClusterPool.js'
import { OrderByType, QueryType } from '../dbPool/DbClusterPoolTypes.js'
import { DanmakuSchema, RemovedDanmakuSchema } from '../dbPool/schema/DanmakuSchema.js'
import { ReviewAppealSchema } from '../dbPool/schema/ReviewAppealSchema.js'
import { RemovedVideoCommentSchema, VideoCommentSchema } from '../dbPool/schema/VideoCommentSchema.js'
import { RemovedVideoSchema, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'
import { writeReviewLogService } from './ReviewService.js'
import { checkUserTokenService, getUserUuid } from './UserService.js'

type AppealDoc = InferSchemaType<typeof ReviewAppealSchema.schemaInstance>
type RemovedVideoDoc = InferSchemaType<typeof RemovedVideoSchema.schemaInstance>
type RemovedCommentDoc = InferSchemaType<typeof RemovedVideoCommentSchema.schemaInstance>
type RemovedDanmakuDoc = InferSchemaType<typeof RemovedDanmakuSchema.schemaInstance>
type VideoDoc = InferSchemaType<typeof VideoSchema.schemaInstance>
type CommentDoc = InferSchemaType<typeof VideoCommentSchema.schemaInstance>
type DanmakuDoc = InferSchemaType<typeof DanmakuSchema.schemaInstance>

const TARGET_TYPES: ReviewAppealTargetType[] = ['video', 'comment', 'danmaku']
const OBJECT_ID_RE = /^[a-f\d]{24}$/i
const MAX_REASON_LENGTH = 500
const CLAIM_UNSET = {
	reviewClaimedByUid: 1,
	reviewClaimedByUUID: 1,
	reviewClaimedAt: 1,
} as const

const isValidTargetType = (value: string): value is ReviewAppealTargetType => (
	TARGET_TYPES.includes(value as ReviewAppealTargetType)
)

const isDuplicateKeyError = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') {
		return false
	}
	return (error as { code?: number }).code === 11000
}

const mapAppeal = (doc: AppealDoc & { _id?: unknown }): ReviewAppealItemDto => ({
	appealId: String(doc._id),
	targetType: doc.targetType as ReviewAppealTargetType,
	targetId: doc.targetId,
	applicantUid: doc.applicantUid,
	applicantUUID: doc.applicantUUID,
	appealReason: doc.appealReason,
	rejectReasonSnapshot: doc.rejectReasonSnapshot,
	originalRejectedByUid: doc.originalRejectedByUid ?? undefined,
	status: doc.status as ReviewAppealStatus,
	reviewClaimedByUid: doc.reviewClaimedByUid ?? undefined,
	reviewClaimedAt: doc.reviewClaimedAt ?? undefined,
	adminDecisionReason: doc.adminDecisionReason ?? undefined,
	createdAt: doc.createdAt,
	editDateTime: doc.editDateTime,
})

type SessionOk = { success: true, uuid: string }
type SessionFail = { success: false, message: string }

const assertUserSession = async (uid: number, token: string): Promise<SessionOk | SessionFail> => {
	if (!(await checkUserTokenService(uid, token)).success) {
		return { success: false, message: '用户校验未通过' }
	}
	const uuid = await getUserUuid(uid)
	if (!uuid) {
		return { success: false, message: '无法获取用户 UUID' }
	}
	return { success: true, uuid }
}

type RemovedSnapshot = {
	rejectReason: string
	rejectedByUid?: number
	ownerUid: number
}

/**
 * 读取可申诉的 removed 快照（须有驳回理由且作者匹配可选）
 * @param targetType 类型
 * @param targetId 对象 ID
 * @returns 快照或失败原因
 */
const loadRejectedRemovedSnapshot = async (
	targetType: ReviewAppealTargetType,
	targetId: string,
): Promise<{ success: true, snapshot: RemovedSnapshot } | { success: false, message: string }> => {
	if (targetType === 'video') {
		const videoId = Number(targetId)
		if (!Number.isInteger(videoId) || videoId <= 0) {
			return { success: false, message: '目标视频 ID 不合法' }
		}
		const result = await selectDataFromMongoDB<RemovedVideoDoc>(
			{
				videoId,
				_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
			} as QueryType<RemovedVideoDoc>,
			{},
			RemovedVideoSchema.schemaInstance,
			RemovedVideoSchema.collectionName,
		)
		const doc = result.result?.[0]
		if (!result.success || !doc || !doc._reviewRejectReason_) {
			return { success: false, message: '未找到可申诉的已驳回视频' }
		}
		return {
			success: true,
			snapshot: {
				rejectReason: doc._reviewRejectReason_,
				rejectedByUid: doc._reviewRejectedByUid_ ?? undefined,
				ownerUid: doc.uploaderId,
			},
		}
	}

	if (targetType === 'comment') {
		if (!targetId.trim()) {
			return { success: false, message: '目标评论路由不合法' }
		}
		const result = await selectDataFromMongoDB<RemovedCommentDoc>(
			{
				commentRoute: targetId.trim(),
				_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
			} as QueryType<RemovedCommentDoc>,
			{},
			RemovedVideoCommentSchema.schemaInstance,
			RemovedVideoCommentSchema.collectionName,
		)
		const doc = result.result?.[0]
		if (!result.success || !doc || !doc._reviewRejectReason_) {
			return { success: false, message: '未找到可申诉的已驳回评论' }
		}
		return {
			success: true,
			snapshot: {
				rejectReason: doc._reviewRejectReason_,
				rejectedByUid: doc._reviewRejectedByUid_ ?? undefined,
				ownerUid: doc.uid,
			},
		}
	}

	if (!OBJECT_ID_RE.test(targetId)) {
		return { success: false, message: '目标弹幕 ID 不合法' }
	}
	const result = await selectDataFromMongoDB<RemovedDanmakuDoc>(
		{
			_id: targetId,
			_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
		} as QueryType<RemovedDanmakuDoc>,
		{},
		RemovedDanmakuSchema.schemaInstance,
		RemovedDanmakuSchema.collectionName,
	)
	const doc = result.result?.[0]
	if (!result.success || !doc || !doc._reviewRejectReason_) {
		return { success: false, message: '未找到可申诉的已驳回弹幕' }
	}
	return {
		success: true,
		snapshot: {
			rejectReason: doc._reviewRejectReason_,
			rejectedByUid: doc._reviewRejectedByUid_ ?? undefined,
			ownerUid: doc.uid,
		},
	}
}

/**
 * 作者创建申诉
 * @param request 创建请求
 * @param uid 用户 UID
 * @param token 用户 token
 * @returns 操作结果
 */
export const createReviewAppealService = async (
	request: CreateReviewAppealRequestDto,
	uid: number,
	token: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const appealReason = request.appealReason?.trim() ?? ''
		if (!isValidTargetType(request.targetType) || !request.targetId?.trim()) {
			return { success: false, message: '创建申诉失败，参数不合法' }
		}
		if (!appealReason || appealReason.length > MAX_REASON_LENGTH) {
			return { success: false, message: '创建申诉失败，申诉理由不合法' }
		}

		const session = await assertUserSession(uid, token)
		if (session.success === false) {
			return { success: false, message: `创建申诉失败，${session.message}` }
		}

		const removed = await loadRejectedRemovedSnapshot(request.targetType, request.targetId.trim())
		if (removed.success === false) {
			return { success: false, message: removed.message }
		}
		if (removed.snapshot.ownerUid !== uid) {
			return { success: false, message: '创建申诉失败，仅内容作者可申诉' }
		}

		const now = Date.now()
		const doc: AppealDoc = {
			targetType: request.targetType,
			targetId: request.targetId.trim(),
			applicantUid: uid,
			applicantUUID: session.uuid,
			appealReason,
			rejectReasonSnapshot: removed.snapshot.rejectReason,
			originalRejectedByUid: removed.snapshot.rejectedByUid,
			status: 'open',
			createdAt: now,
			editDateTime: now,
		}

		try {
			const inserted = await insertData2MongoDB(
				doc,
				ReviewAppealSchema.schemaInstance,
				ReviewAppealSchema.collectionName,
				{ preserveError: true },
			)
			if (!inserted.success) {
				return { success: false, message: '创建申诉失败' }
			}
		} catch (error) {
			if (isDuplicateKeyError(error)) {
				return { success: false, message: '创建申诉失败，该内容已有进行中的申诉' }
			}
			throw error
		}

		await writeReviewLogService(
			request.targetType,
			request.targetId.trim(),
			'appeal_create',
			uid,
			session.uuid,
			{ appealReason },
		)
		return { success: true, message: '创建申诉成功' }
	} catch (error) {
		logging('ERROR', '创建申诉失败', error, { uid, request })
		return { success: false, message: '创建申诉时出错' }
	}
}

/**
 * 我的申诉列表
 * @param uid 用户 UID
 * @param token 用户 token
 * @returns 申诉列表
 */
export const getMyReviewAppealListService = async (
	uid: number,
	token: string,
): Promise<ReviewAppealListResponseDto> => {
	try {
		const session = await assertUserSession(uid, token)
		if (session.success === false) {
			return { success: false, message: `获取申诉失败，${session.message}`, appealsCount: 0, appeals: [] }
		}

		const sort: OrderByType<AppealDoc> = { createdAt: -1 }
		const result = await selectDataFromMongoDB<AppealDoc>(
			{ applicantUid: uid },
			{},
			ReviewAppealSchema.schemaInstance,
			ReviewAppealSchema.collectionName,
			undefined,
			sort,
		)
		if (!result.success || !result.result) {
			return { success: false, message: '获取申诉失败', appealsCount: 0, appeals: [] }
		}
		const appeals = result.result.map(item => mapAppeal(item as AppealDoc & { _id?: unknown }))
		return { success: true, message: '获取申诉成功', appealsCount: appeals.length, appeals }
	} catch (error) {
		logging('ERROR', '获取我的申诉失败', error, { uid })
		return { success: false, message: '获取申诉时出错', appealsCount: 0, appeals: [] }
	}
}

/**
 * 我的已驳回内容摘要（便于发起申诉）
 * @param uid 用户 UID
 * @param token 用户 token
 * @returns 摘要列表
 */
export const getMyRejectedContentListService = async (
	uid: number,
	token: string,
): Promise<ReviewRejectedContentListResponseDto> => {
	try {
		const session = await assertUserSession(uid, token)
		if (session.success === false) {
			return { success: false, message: `获取已驳回内容失败，${session.message}`, itemsCount: 0, items: [] }
		}

		const [videos, comments, danmakus] = await Promise.all([
			selectDataFromMongoDB<RemovedVideoDoc>(
				{
					uploaderId: uid,
					_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
				} as QueryType<RemovedVideoDoc>,
				{},
				RemovedVideoSchema.schemaInstance,
				RemovedVideoSchema.collectionName,
			),
			selectDataFromMongoDB<RemovedCommentDoc>(
				{
					uid,
					_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
				} as QueryType<RemovedCommentDoc>,
				{},
				RemovedVideoCommentSchema.schemaInstance,
				RemovedVideoCommentSchema.collectionName,
			),
			selectDataFromMongoDB<RemovedDanmakuDoc>(
				{
					uid,
					_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
				} as QueryType<RemovedDanmakuDoc>,
				{},
				RemovedDanmakuSchema.schemaInstance,
				RemovedDanmakuSchema.collectionName,
			),
		])

		const items: ReviewRejectedContentItemDto[] = []
		for (const row of videos.result ?? []) {
			if (!row._reviewRejectReason_) {
				continue
			}
			items.push({
				targetType: 'video',
				targetId: String(row.videoId),
				textOrTitle: row.title,
				reviewRejectReason: row._reviewRejectReason_,
				reviewRejectedAt: row._reviewRejectedAt_ ?? undefined,
			})
		}
		for (const row of comments.result ?? []) {
			if (!row._reviewRejectReason_) {
				continue
			}
			items.push({
				targetType: 'comment',
				targetId: row.commentRoute,
				textOrTitle: row.text,
				reviewRejectReason: row._reviewRejectReason_,
				reviewRejectedAt: row._reviewRejectedAt_ ?? undefined,
			})
		}
		for (const row of danmakus.result ?? []) {
			if (!row._reviewRejectReason_) {
				continue
			}
			const withId = row as RemovedDanmakuDoc & { _id?: unknown }
			items.push({
				targetType: 'danmaku',
				targetId: String(withId._id),
				textOrTitle: row.text,
				reviewRejectReason: row._reviewRejectReason_,
				reviewRejectedAt: row._reviewRejectedAt_ ?? undefined,
			})
		}

		items.sort((a, b) => (b.reviewRejectedAt ?? 0) - (a.reviewRejectedAt ?? 0))
		return { success: true, message: '获取已驳回内容成功', itemsCount: items.length, items }
	} catch (error) {
		logging('ERROR', '获取已驳回内容失败', error, { uid })
		return { success: false, message: '获取已驳回内容时出错', itemsCount: 0, items: [] }
	}
}

const APPEAL_UNCLAIMED_MATCH = {
	status: 'open',
	reviewClaimedByUid: { $exists: false },
}

/**
 * 随机领取一条 open 申诉（排除原驳回人）
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewAppealService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewAppealClaimResponseDto> => {
	try {
		const session = await assertUserSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `领取申诉失败，${session.message}`, appeal: null }
		}

		const now = Date.now()
		for (let i = 0; i < 8; i++) {
			const sampled = await selectDataByAggregateFromMongoDB<AppealDoc & { _id: unknown }>(
				ReviewAppealSchema.schemaInstance,
				ReviewAppealSchema.collectionName,
				[
					{
						$match: {
							...APPEAL_UNCLAIMED_MATCH,
							originalRejectedByUid: { $ne: adminUid },
						},
					},
					{ $sample: { size: 1 } },
				],
			)
			const candidate = sampled.result?.[0]
			if (!sampled.success || !candidate) {
				return { success: true, message: '申诉池为空', appeal: null }
			}

			try {
				const updated = await findOneAndUpdateWithOperators4MongoDB<AppealDoc>(
					{
						_id: candidate._id,
						...APPEAL_UNCLAIMED_MATCH,
						originalRejectedByUid: { $ne: adminUid },
					},
					{
						$set: {
							reviewClaimedByUid: adminUid,
							reviewClaimedByUUID: session.uuid,
							reviewClaimedAt: now,
							editDateTime: now,
						},
					},
					ReviewAppealSchema.schemaInstance,
					ReviewAppealSchema.collectionName,
					{ preserveError: true },
				)
				if (!updated.success || !updated.result) {
					continue
				}
				const mapped = mapAppeal({ ...updated.result, _id: (updated.result as AppealDoc & { _id?: unknown })._id ?? candidate._id })
				await writeReviewLogService(mapped.targetType, mapped.targetId, 'appeal_claim', adminUid, session.uuid, { appealId: mapped.appealId })
				return { success: true, message: '领取申诉成功', appeal: mapped }
			} catch (error) {
				if (isDuplicateKeyError(error)) {
					return { success: false, message: '领取申诉失败，你已持有一条申诉', appeal: null }
				}
				throw error
			}
		}
		return { success: false, message: '领取申诉失败，请重试', appeal: null }
	} catch (error) {
		logging('ERROR', '领取申诉失败', error, { adminUid })
		return { success: false, message: '领取申诉时出错', appeal: null }
	}
}

/**
 * 指定领取一条 open 申诉
 * @param request appealId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewAppealByIdService = async (
	request: ReviewAppealByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewAppealClaimResponseDto> => {
	try {
		if (!request.appealId || !OBJECT_ID_RE.test(request.appealId)) {
			return { success: false, message: '指定领取失败，申诉 ID 不合法', appeal: null }
		}
		const session = await assertUserSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `指定领取失败，${session.message}`, appeal: null }
		}

		const existing = await selectDataFromMongoDB<AppealDoc>(
			{ _id: request.appealId } as QueryType<AppealDoc>,
			{},
			ReviewAppealSchema.schemaInstance,
			ReviewAppealSchema.collectionName,
		)
		const appeal = existing.result?.[0] as (AppealDoc & { _id?: unknown }) | undefined
		if (!existing.success || !appeal) {
			return { success: false, message: '指定领取失败，申诉不存在', appeal: null }
		}
		if (appeal.originalRejectedByUid === adminUid) {
			return { success: false, message: '指定领取失败，原驳回人不可领取该申诉', appeal: null }
		}

		const now = Date.now()
		try {
			const updated = await findOneAndUpdateWithOperators4MongoDB<AppealDoc>(
				{ _id: request.appealId, ...APPEAL_UNCLAIMED_MATCH },
				{
					$set: {
						reviewClaimedByUid: adminUid,
						reviewClaimedByUUID: session.uuid,
						reviewClaimedAt: now,
						editDateTime: now,
					},
				},
				ReviewAppealSchema.schemaInstance,
				ReviewAppealSchema.collectionName,
				{ preserveError: true },
			)
			if (!updated.success || !updated.result) {
				return { success: false, message: '指定领取失败，申诉不可领取', appeal: null }
			}
			const mapped = mapAppeal({ ...updated.result, _id: request.appealId })
			await writeReviewLogService(mapped.targetType, mapped.targetId, 'appeal_claim_by_id', adminUid, session.uuid, { appealId: mapped.appealId })
			return { success: true, message: '指定领取申诉成功', appeal: mapped }
		} catch (error) {
			if (isDuplicateKeyError(error)) {
				return { success: false, message: '指定领取失败，你已持有一条申诉', appeal: null }
			}
			throw error
		}
	} catch (error) {
		logging('ERROR', '指定领取申诉失败', error, { adminUid, appealId: request.appealId })
		return { success: false, message: '指定领取申诉时出错', appeal: null }
	}
}

/**
 * 退回已领取申诉
 * @param request appealId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const releaseReviewAppealService = async (
	request: ReviewAppealByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.appealId || !OBJECT_ID_RE.test(request.appealId)) {
			return { success: false, message: '退回申诉失败，ID 不合法' }
		}
		const session = await assertUserSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `退回申诉失败，${session.message}` }
		}

		const updated = await findOneAndUpdateWithOperators4MongoDB<AppealDoc>(
			{ _id: request.appealId, status: 'open', reviewClaimedByUid: adminUid },
			{ $unset: CLAIM_UNSET, $set: { editDateTime: Date.now() } },
			ReviewAppealSchema.schemaInstance,
			ReviewAppealSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '退回申诉失败，仅领取人可退回' }
		}
		const mapped = mapAppeal({ ...updated.result, _id: request.appealId })
		await writeReviewLogService(mapped.targetType, mapped.targetId, 'appeal_release', adminUid, session.uuid, { appealId: request.appealId })
		return { success: true, message: '退回申诉成功' }
	} catch (error) {
		logging('ERROR', '退回申诉失败', error, { adminUid, appealId: request.appealId })
		return { success: false, message: '退回申诉时出错' }
	}
}

/**
 * 当前管理员已领取的申诉
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const getReviewAppealAdminMineService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewAppealClaimResponseDto> => {
	try {
		const session = await assertUserSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取已领取申诉失败，${session.message}`, appeal: null }
		}

		const result = await selectDataFromMongoDB<AppealDoc>(
			{ status: 'open', reviewClaimedByUid: adminUid },
			{},
			ReviewAppealSchema.schemaInstance,
			ReviewAppealSchema.collectionName,
		)
		const appeal = result.result?.[0] as (AppealDoc & { _id?: unknown }) | undefined
		if (!result.success) {
			return { success: false, message: '获取已领取申诉失败', appeal: null }
		}
		if (!appeal) {
			return { success: true, message: '当前未领取申诉', appeal: null }
		}
		return { success: true, message: '获取已领取申诉成功', appeal: mapAppeal(appeal) }
	} catch (error) {
		logging('ERROR', '获取已领取申诉失败', error, { adminUid })
		return { success: false, message: '获取已领取申诉时出错', appeal: null }
	}
}

/**
 * 将 removed 文档恢复为待审活文档
 * @param targetType 类型
 * @param targetId 对象 ID
 * @param mongoSession 事务 session
 */
const restoreRejectedContentToPending = async (
	targetType: ReviewAppealTargetType,
	targetId: string,
	mongoSession: mongoose.ClientSession,
): Promise<void> => {
	const now = Date.now()

	if (targetType === 'video') {
		const videoId = Number(targetId)
		const selected = await selectDataFromMongoDB<RemovedVideoDoc>(
			{
				videoId,
				_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
			} as QueryType<RemovedVideoDoc>,
			{},
			RemovedVideoSchema.schemaInstance,
			RemovedVideoSchema.collectionName,
			{ session: mongoSession, preserveError: true },
		)
		const removed = selected.result?.[0]
		if (!selected.success || !removed) {
			throw new Error('恢复失败，已驳回视频不存在')
		}
		const liveDoc: VideoDoc = {
			videoId: removed.videoId,
			title: removed.title,
			videoPart: removed.videoPart,
			image: removed.image,
			uploadDate: removed.uploadDate,
			watchedCount: removed.watchedCount,
			uploaderUUID: removed.uploaderUUID,
			uploaderId: removed.uploaderId,
			duration: removed.duration,
			description: removed.description,
			videoCategory: removed.videoCategory,
			copyright: removed.copyright,
			originalAuthor: removed.originalAuthor,
			originalLink: removed.originalLink,
			pushToFeed: removed.pushToFeed,
			ensureOriginal: removed.ensureOriginal,
			videoTagList: removed.videoTagList,
			pendingReview: true,
			reviewHighlighted: false,
			editDateTime: now,
		}
		await insertData2MongoDB(liveDoc, VideoSchema.schemaInstance, VideoSchema.collectionName, {
			session: mongoSession,
			preserveError: true,
		})
		const deleted = await deleteOneDataFromMongoDB<RemovedVideoDoc>(
			{ videoId } as QueryType<RemovedVideoDoc>,
			RemovedVideoSchema.schemaInstance,
			RemovedVideoSchema.collectionName,
			{ session: mongoSession },
		)
		if (!deleted.success || !deleted.result?.deletedCount) {
			throw new Error('恢复失败，删除 removed 视频失败')
		}
		return
	}

	if (targetType === 'comment') {
		const selected = await selectDataFromMongoDB<RemovedCommentDoc>(
			{
				commentRoute: targetId,
				_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
			} as QueryType<RemovedCommentDoc>,
			{},
			RemovedVideoCommentSchema.schemaInstance,
			RemovedVideoCommentSchema.collectionName,
			{ session: mongoSession, preserveError: true },
		)
		const removed = selected.result?.[0]
		if (!selected.success || !removed) {
			throw new Error('恢复失败，已驳回评论不存在')
		}
		const liveDoc: CommentDoc = {
			commentRoute: removed.commentRoute,
			videoId: removed.videoId,
			UUID: removed.UUID,
			uid: removed.uid,
			emitTime: removed.emitTime,
			text: removed.text,
			upvoteCount: removed.upvoteCount,
			downvoteCount: removed.downvoteCount,
			voteRevision: removed.voteRevision,
			commentIndex: removed.commentIndex,
			subComments: removed.subComments,
			subCommentsCount: removed.subCommentsCount,
			pendingReview: true,
			reviewHighlighted: false,
			reviewMatchedKeywords: removed.reviewMatchedKeywords ?? [],
			editDateTime: now,
		}
		await insertData2MongoDB(liveDoc, VideoCommentSchema.schemaInstance, VideoCommentSchema.collectionName, {
			session: mongoSession,
			preserveError: true,
		})
		const deleted = await deleteOneDataFromMongoDB<RemovedCommentDoc>(
			{ commentRoute: targetId } as QueryType<RemovedCommentDoc>,
			RemovedVideoCommentSchema.schemaInstance,
			RemovedVideoCommentSchema.collectionName,
			{ session: mongoSession },
		)
		if (!deleted.success || !deleted.result?.deletedCount) {
			throw new Error('恢复失败，删除 removed 评论失败')
		}
		return
	}

	const selected = await selectDataFromMongoDB<RemovedDanmakuDoc>(
		{
			_id: targetId,
			_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
		} as QueryType<RemovedDanmakuDoc>,
		{},
		RemovedDanmakuSchema.schemaInstance,
		RemovedDanmakuSchema.collectionName,
		{ session: mongoSession, preserveError: true },
	)
	const removed = selected.result?.[0] as (RemovedDanmakuDoc & { _id?: unknown }) | undefined
	if (!selected.success || !removed) {
		throw new Error('恢复失败，已驳回弹幕不存在')
	}
	const liveDoc = {
		_id: removed._id ?? targetId,
		videoId: removed.videoId,
		UUID: removed.UUID,
		uid: removed.uid,
		time: removed.time,
		text: removed.text,
		color: removed.color,
		fontSize: removed.fontSize,
		mode: removed.mode,
		enableRainbow: removed.enableRainbow,
		pendingReview: true,
		reviewHighlighted: false,
		reviewMatchedKeywords: removed.reviewMatchedKeywords ?? [],
		editDateTime: now,
	} as DanmakuDoc & { _id: unknown }
	await insertData2MongoDB(liveDoc, DanmakuSchema.schemaInstance, DanmakuSchema.collectionName, {
		session: mongoSession,
		preserveError: true,
	})
	const deleted = await deleteOneDataFromMongoDB<RemovedDanmakuDoc>(
		{ _id: targetId } as QueryType<RemovedDanmakuDoc>,
		RemovedDanmakuSchema.schemaInstance,
		RemovedDanmakuSchema.collectionName,
		{ session: mongoSession },
	)
	if (!deleted.success || !deleted.result?.deletedCount) {
		throw new Error('恢复失败，删除 removed 弹幕失败')
	}
}

/**
 * 通过申诉：恢复内容进待审池
 * @param request appealId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const approveReviewAppealService = async (
	request: ReviewAppealByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.appealId || !OBJECT_ID_RE.test(request.appealId)) {
			return { success: false, message: '通过申诉失败，ID 不合法' }
		}
		const session = await assertUserSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `通过申诉失败，${session.message}` }
		}

		const existing = await selectDataFromMongoDB<AppealDoc>(
			{ _id: request.appealId, status: 'open', reviewClaimedByUid: adminUid } as QueryType<AppealDoc>,
			{},
			ReviewAppealSchema.schemaInstance,
			ReviewAppealSchema.collectionName,
		)
		const appeal = existing.result?.[0] as (AppealDoc & { _id?: unknown }) | undefined
		if (!existing.success || !appeal) {
			return { success: false, message: '通过申诉失败，仅领取人可操作' }
		}

		try {
			await withMongoDBTransaction(async mongoSession => {
				await restoreRejectedContentToPending(
					appeal.targetType as ReviewAppealTargetType,
					appeal.targetId,
					mongoSession,
				)
				const updated = await findOneAndUpdateWithOperators4MongoDB<AppealDoc>(
					{ _id: request.appealId, status: 'open', reviewClaimedByUid: adminUid },
					{
						$set: { status: 'approved', editDateTime: Date.now() },
						$unset: CLAIM_UNSET,
					},
					ReviewAppealSchema.schemaInstance,
					ReviewAppealSchema.collectionName,
					{ session: mongoSession, preserveError: true },
				)
				if (!updated.success || !updated.result) {
					throw new Error('更新申诉状态失败')
				}
			})
		} catch (error) {
			if (isDuplicateKeyError(error)) {
				return { success: false, message: '通过申诉失败，活库已存在冲突记录' }
			}
			logging('ERROR', '通过申诉事务失败', error, { appealId: request.appealId, adminUid })
			return { success: false, message: '通过申诉时出错' }
		}

		await writeReviewLogService(
			appeal.targetType,
			appeal.targetId,
			'appeal_approve',
			adminUid,
			session.uuid,
			{ appealId: request.appealId },
		)
		return { success: true, message: '通过申诉成功，内容已回到待审池' }
	} catch (error) {
		logging('ERROR', '通过申诉失败', error, { adminUid, appealId: request.appealId })
		return { success: false, message: '通过申诉时出错' }
	}
}

/**
 * 驳回申诉（内容保持 removed）
 * @param request appealId + reason
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const rejectReviewAppealService = async (
	request: RejectReviewAppealRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const reason = request.reason?.trim() ?? ''
		if (!request.appealId || !OBJECT_ID_RE.test(request.appealId)) {
			return { success: false, message: '驳回申诉失败，ID 不合法' }
		}
		if (!reason || reason.length > MAX_REASON_LENGTH) {
			return { success: false, message: '驳回申诉失败，理由不合法' }
		}
		const session = await assertUserSession(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `驳回申诉失败，${session.message}` }
		}

		const updated = await findOneAndUpdateWithOperators4MongoDB<AppealDoc>(
			{ _id: request.appealId, status: 'open', reviewClaimedByUid: adminUid },
			{
				$set: {
					status: 'rejected',
					adminDecisionReason: reason,
					editDateTime: Date.now(),
				},
				$unset: CLAIM_UNSET,
			},
			ReviewAppealSchema.schemaInstance,
			ReviewAppealSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '驳回申诉失败，仅领取人可操作' }
		}

		const mapped = mapAppeal({ ...updated.result, _id: request.appealId })
		await writeReviewLogService(
			mapped.targetType,
			mapped.targetId,
			'appeal_reject',
			adminUid,
			session.uuid,
			{ appealId: request.appealId, reason },
		)
		return { success: true, message: '驳回申诉成功' }
	} catch (error) {
		logging('ERROR', '驳回申诉失败', error, { adminUid, appealId: request.appealId })
		return { success: false, message: '驳回申诉时出错' }
	}
}
