import mongoose, { InferSchemaType, PipelineStage } from 'mongoose'
import {
	RejectReviewCommentRequestDto,
	RejectReviewDanmakuRequestDto,
	ReviewCommentByRouteRequestDto,
	ReviewCommentClaimResponseDto,
	ReviewCommentHighlightListResponseDto,
	ReviewCommentItemDto,
	ReviewDanmakuByIdRequestDto,
	ReviewDanmakuClaimResponseDto,
	ReviewDanmakuHighlightListResponseDto,
	ReviewDanmakuItemDto,
	ReviewSimpleResponseDto,
} from '../controller/ReviewControllerDto.js'
import {
	deleteOneDataFromMongoDB,
	findOneAndUpdateWithOperators4MongoDB,
	insertData2MongoDB,
	selectDataByAggregateFromMongoDB,
	selectDataFromMongoDB,
} from '../dbPool/DbClusterPool.js'
import { QueryType } from '../dbPool/DbClusterPoolTypes.js'
import { DanmakuSchema, RemovedDanmakuSchema } from '../dbPool/schema/DanmakuSchema.js'
import { RemovedVideoCommentSchema, VideoCommentSchema } from '../dbPool/schema/VideoCommentSchema.js'
import { logging } from './loggingService.js'
import { writeReviewLogService } from './ReviewService.js'
import { checkUserTokenService, getUserUuid } from './UserService.js'

type CommentDoc = InferSchemaType<typeof VideoCommentSchema.schemaInstance>
type RemovedCommentDoc = InferSchemaType<typeof RemovedVideoCommentSchema.schemaInstance>
type DanmakuDoc = InferSchemaType<typeof DanmakuSchema.schemaInstance>
type RemovedDanmakuDoc = InferSchemaType<typeof RemovedDanmakuSchema.schemaInstance>

const CLAIM_UNSET = { reviewClaimedByUid: 1, reviewClaimedByUUID: 1, reviewClaimedAt: 1 } as const

const isDuplicateKey = (error: unknown): boolean =>
	!!(error && typeof error === 'object' && (error as { code?: number }).code === 11000)

const assertAdmin = async (adminUid: number, adminToken: string) => {
	if (!(await checkUserTokenService(adminUid, adminToken)).success) {
		return { success: false as const, message: '用户校验未通过' }
	}
	const uuid = await getUserUuid(adminUid)
	if (!uuid) {
		return { success: false as const, message: 'UUID 不存在' }
	}
	return { success: true as const, uuid }
}

const mapComment = (doc: CommentDoc): ReviewCommentItemDto => ({
	commentRoute: doc.commentRoute,
	videoId: doc.videoId,
	uid: doc.uid,
	UUID: doc.UUID,
	emitTime: doc.emitTime,
	text: doc.text,
	commentIndex: doc.commentIndex,
	reviewMatchedKeywords: doc.reviewMatchedKeywords ?? undefined,
	reviewClaimedByUid: doc.reviewClaimedByUid ?? undefined,
	reviewClaimedAt: doc.reviewClaimedAt ?? undefined,
	reviewHighlighted: doc.reviewHighlighted === true,
	reviewHighlightedByUid: doc.reviewHighlightedByUid ?? undefined,
	reviewHighlightedAt: doc.reviewHighlightedAt ?? undefined,
})

const mapDanmaku = (doc: DanmakuDoc & { _id?: unknown }): ReviewDanmakuItemDto => ({
	danmakuId: String(doc._id),
	videoId: doc.videoId,
	uid: doc.uid,
	UUID: doc.UUID,
	time: doc.time,
	text: doc.text,
	color: doc.color,
	fontSize: doc.fontSize,
	mode: doc.mode,
	enableRainbow: doc.enableRainbow === true,
	reviewMatchedKeywords: doc.reviewMatchedKeywords ?? undefined,
	reviewClaimedByUid: doc.reviewClaimedByUid ?? undefined,
	reviewClaimedAt: doc.reviewClaimedAt ?? undefined,
	reviewHighlighted: doc.reviewHighlighted === true,
	reviewHighlightedByUid: doc.reviewHighlightedByUid ?? undefined,
	reviewHighlightedAt: doc.reviewHighlightedAt ?? undefined,
})

const unclaimedMatch = {
	pendingReview: true,
	reviewHighlighted: { $ne: true },
	reviewClaimedByUid: { $exists: false },
}

/**
 * 随机领取待审评论
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewCommentService = async (adminUid: number, adminToken: string): Promise<ReviewCommentClaimResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `领取评论失败，${session.message}`, comment: null }
		}
		const { collectionName, schemaInstance } = VideoCommentSchema
		for (let i = 0; i < 5; i++) {
			const sample = await selectDataByAggregateFromMongoDB<CommentDoc>(schemaInstance, collectionName, [
				{ $match: unclaimedMatch },
				{ $sample: { size: 1 } },
			])
			const candidate = sample.result?.[0] as (CommentDoc & { _id?: unknown }) | undefined
			if (!sample.success || !candidate) {
				return { success: true, message: '评论审核池为空', comment: null }
			}
			const now = Date.now()
			try {
				const updated = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
					{ _id: candidate._id, ...unclaimedMatch },
					{ $set: { reviewClaimedByUid: adminUid, reviewClaimedByUUID: session.uuid, reviewClaimedAt: now, editDateTime: now } },
					schemaInstance,
					collectionName,
					{ preserveError: true },
				)
				if (!updated.success || !updated.result) {
					continue
				}
				await writeReviewLogService('comment', updated.result.commentRoute, 'claim', adminUid, session.uuid)
				return { success: true, message: '领取评论成功', comment: mapComment(updated.result) }
			} catch (error) {
				if (isDuplicateKey(error)) {
					return { success: false, message: '领取评论失败，已持有一条待审评论', comment: null }
				}
				throw error
			}
		}
		return { success: false, message: '领取评论失败，请重试', comment: null }
	} catch (error) {
		logging('ERROR', '随机领取待审评论失败', error, { adminUid })
		return { success: false, message: '领取评论时出错', comment: null }
	}
}

/**
 * 指定领取待审评论
 * @param request commentRoute
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewCommentByRouteService = async (
	request: ReviewCommentByRouteRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewCommentClaimResponseDto> => {
	try {
		if (!request.commentRoute) {
			return { success: false, message: '指定领取失败，参数不合法', comment: null }
		}
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `指定领取失败，${session.message}`, comment: null }
		}
		const now = Date.now()
		try {
			const updated = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
				{ commentRoute: request.commentRoute, ...unclaimedMatch },
				{ $set: { reviewClaimedByUid: adminUid, reviewClaimedByUUID: session.uuid, reviewClaimedAt: now, editDateTime: now } },
				VideoCommentSchema.schemaInstance,
				VideoCommentSchema.collectionName,
				{ preserveError: true },
			)
			if (!updated.success || !updated.result) {
				return { success: false, message: '指定领取失败，评论不可领取', comment: null }
			}
			await writeReviewLogService('comment', updated.result.commentRoute, 'claim_by_id', adminUid, session.uuid)
			return { success: true, message: '指定领取评论成功', comment: mapComment(updated.result) }
		} catch (error) {
			if (isDuplicateKey(error)) {
				return { success: false, message: '指定领取失败，已持有一条待审评论', comment: null }
			}
			throw error
		}
	} catch (error) {
		logging('ERROR', '指定领取待审评论失败', error, { adminUid, commentRoute: request.commentRoute })
		return { success: false, message: '指定领取评论时出错', comment: null }
	}
}

/**
 * 退回已领取评论
 * @param request commentRoute
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const releaseReviewCommentService = async (
	request: ReviewCommentByRouteRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `退回失败，${session.message}` }
		}
		const updated = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
			{ commentRoute: request.commentRoute, pendingReview: true, reviewClaimedByUid: adminUid },
			{ $unset: CLAIM_UNSET, $set: { editDateTime: Date.now() } },
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '退回失败，仅领取人可退回' }
		}
		await writeReviewLogService('comment', request.commentRoute, 'release', adminUid, session.uuid)
		return { success: true, message: '退回普通池成功' }
	} catch (error) {
		logging('ERROR', '退回待审评论失败', error, { adminUid, commentRoute: request.commentRoute })
		return { success: false, message: '退回评论时出错' }
	}
}

/**
 * 当前已领取评论
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns mine
 */
export const getReviewCommentMineService = async (adminUid: number, adminToken: string): Promise<ReviewCommentClaimResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取失败，${session.message}`, comment: null }
		}
		const result = await selectDataFromMongoDB<CommentDoc>(
			{ pendingReview: true, reviewClaimedByUid: adminUid },
			{},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		const comment = result.result?.[0]
		if (!result.success || !comment) {
			return { success: true, message: '当前未领取评论', comment: null }
		}
		return { success: true, message: '获取已领取评论成功', comment: mapComment(comment) }
	} catch (error) {
		logging('ERROR', '获取已领取评论失败', error, { adminUid })
		return { success: false, message: '获取已领取评论时出错', comment: null }
	}
}

/**
 * 通过待审评论
 * @param request commentRoute
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const approveReviewCommentService = async (
	request: ReviewCommentByRouteRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `通过失败，${session.message}` }
		}
		const selected = await selectDataFromMongoDB<CommentDoc>(
			{ commentRoute: request.commentRoute, pendingReview: true },
			{},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		const comment = selected.result?.[0]
		if (!selected.success || !comment) {
			return { success: false, message: '通过失败，评论不存在或非待审' }
		}
		const isHighlighted = comment.reviewHighlighted === true
		if (!isHighlighted && comment.reviewClaimedByUid !== adminUid) {
			return { success: false, message: '通过失败，须先领取该评论' }
		}
		const where = isHighlighted
			? { commentRoute: request.commentRoute, pendingReview: true, reviewHighlighted: true }
			: { commentRoute: request.commentRoute, pendingReview: true, reviewClaimedByUid: adminUid }
		const updated = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
			where,
			{
				$set: { pendingReview: false, reviewHighlighted: false, editDateTime: Date.now() },
				$unset: { ...CLAIM_UNSET, reviewHighlightedByUid: 1, reviewHighlightedAt: 1 },
			},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '通过失败，状态已变更' }
		}
		await writeReviewLogService('comment', request.commentRoute, 'approve', adminUid, session.uuid)
		return { success: true, message: '通过评论审核成功' }
	} catch (error) {
		logging('ERROR', '通过待审评论失败', error, { adminUid, commentRoute: request.commentRoute })
		return { success: false, message: '通过评论时出错' }
	}
}

/**
 * 驳回待审评论
 * @param request commentRoute + reason
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const rejectReviewCommentService = async (
	request: RejectReviewCommentRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const reason = typeof request.reason === 'string' ? request.reason.trim() : ''
		if (!request.commentRoute || !reason || reason.length > 500) {
			return { success: false, message: '驳回失败，参数不合法' }
		}
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `驳回失败，${session.message}` }
		}
		const selected = await selectDataFromMongoDB<CommentDoc>(
			{ commentRoute: request.commentRoute, pendingReview: true },
			{},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		const comment = selected.result?.[0] as (CommentDoc & { _id?: unknown }) | undefined
		if (!selected.success || !comment) {
			return { success: false, message: '驳回失败，评论不存在或非待审' }
		}
		if (comment.reviewHighlighted !== true && comment.reviewClaimedByUid !== adminUid) {
			return { success: false, message: '驳回失败，普通池仅领取人可驳回' }
		}

		const now = Date.now()
		const rejectFilter = comment.reviewHighlighted === true
			? { commentRoute: request.commentRoute, pendingReview: true, reviewHighlighted: true }
			: { commentRoute: request.commentRoute, pendingReview: true, reviewClaimedByUid: adminUid }

		const mongoSession = await mongoose.startSession()
		mongoSession.startTransaction()
		try {
			const taken = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
				rejectFilter,
				{ $set: { pendingReview: false, editDateTime: now } },
				VideoCommentSchema.schemaInstance,
				VideoCommentSchema.collectionName,
				{ session: mongoSession, preserveError: true },
			)
			if (!taken.success || !taken.result) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，状态已变更，请重试' }
			}

			const forArchive = { ...taken.result } as CommentDoc & { _id?: unknown }
			delete forArchive._id
			const removed: RemovedCommentDoc = {
				...forArchive,
				pendingReview: false,
				_operatorUUID_: session.uuid,
				_operatorUid_: adminUid,
				_reviewRejectReason_: reason,
				_reviewRejectedAt_: now,
				_reviewRejectedByUid_: adminUid,
				_reviewRejectedByUUID_: session.uuid,
				editDateTime: now,
			}
			const saved = await insertData2MongoDB(
				removed,
				RemovedVideoCommentSchema.schemaInstance,
				RemovedVideoCommentSchema.collectionName,
				{ session: mongoSession, preserveError: true },
			)
			if (!saved.success) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，归档失败' }
			}
			const deleted = await deleteOneDataFromMongoDB<CommentDoc>(
				{ commentRoute: request.commentRoute },
				VideoCommentSchema.schemaInstance,
				VideoCommentSchema.collectionName,
				{ session: mongoSession },
			)
			if (!deleted.success || !deleted.result?.deletedCount) {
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
			logging('ERROR', '驳回评论事务失败', error, { commentRoute: request.commentRoute })
			return { success: false, message: '驳回评论时出错' }
		}
		await writeReviewLogService('comment', request.commentRoute, 'reject', adminUid, session.uuid, { reason })
		return { success: true, message: '驳回评论成功' }
	} catch (error) {
		logging('ERROR', '驳回待审评论失败', error, { adminUid, commentRoute: request.commentRoute })
		return { success: false, message: '驳回评论时出错' }
	}
}

/**
 * 评论移入高亮池
 * @param request commentRoute
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const highlightReviewCommentService = async (
	request: ReviewCommentByRouteRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `高亮失败，${session.message}` }
		}
		const now = Date.now()
		const updated = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
			{ commentRoute: request.commentRoute, pendingReview: true, reviewClaimedByUid: adminUid, reviewHighlighted: { $ne: true } },
			{
				$set: { reviewHighlighted: true, reviewHighlightedByUid: adminUid, reviewHighlightedAt: now, editDateTime: now },
				$unset: CLAIM_UNSET,
			},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '高亮失败，仅领取人可操作' }
		}
		await writeReviewLogService('comment', request.commentRoute, 'highlight', adminUid, session.uuid)
		return { success: true, message: '移入高亮池成功' }
	} catch (error) {
		logging('ERROR', '高亮评论失败', error, { adminUid, commentRoute: request.commentRoute })
		return { success: false, message: '高亮评论时出错' }
	}
}

/**
 * 评论退出高亮池
 * @param request commentRoute
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const unhighlightReviewCommentService = async (
	request: ReviewCommentByRouteRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `取消高亮失败，${session.message}` }
		}
		const updated = await findOneAndUpdateWithOperators4MongoDB<CommentDoc>(
			{ commentRoute: request.commentRoute, pendingReview: true, reviewHighlighted: true },
			{
				$set: { reviewHighlighted: false, editDateTime: Date.now() },
				$unset: { reviewHighlightedByUid: 1, reviewHighlightedAt: 1, ...CLAIM_UNSET },
			},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '取消高亮失败，评论不在高亮池' }
		}
		await writeReviewLogService('comment', request.commentRoute, 'unhighlight', adminUid, session.uuid)
		return { success: true, message: '已退回普通池' }
	} catch (error) {
		logging('ERROR', '取消高亮评论失败', error, { adminUid, commentRoute: request.commentRoute })
		return { success: false, message: '取消高亮时出错' }
	}
}

/**
 * 评论高亮池列表
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 列表
 */
export const getReviewCommentHighlightListService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewCommentHighlightListResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取失败，${session.message}`, commentsCount: 0, comments: [] }
		}
		const result = await selectDataFromMongoDB<CommentDoc>(
			{ pendingReview: true, reviewHighlighted: true },
			{},
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		const comments = (result.result ?? []).map(mapComment)
		return { success: true, message: '获取高亮池成功', commentsCount: comments.length, comments }
	} catch (error) {
		logging('ERROR', '获取评论高亮池失败', error, { adminUid })
		return { success: false, message: '获取高亮池时出错', commentsCount: 0, comments: [] }
	}
}

/**
 * 随机领取待审弹幕
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewDanmakuService = async (adminUid: number, adminToken: string): Promise<ReviewDanmakuClaimResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `领取弹幕失败，${session.message}`, danmaku: null }
		}
		const { collectionName, schemaInstance } = DanmakuSchema
		for (let i = 0; i < 5; i++) {
			const sample = await selectDataByAggregateFromMongoDB<DanmakuDoc>(schemaInstance, collectionName, [
				{ $match: unclaimedMatch },
				{ $sample: { size: 1 } },
			] as PipelineStage[])
			const candidate = sample.result?.[0] as (DanmakuDoc & { _id?: unknown }) | undefined
			if (!sample.success || !candidate) {
				return { success: true, message: '弹幕审核池为空', danmaku: null }
			}
			const now = Date.now()
			try {
				const updated = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
					{ _id: candidate._id, ...unclaimedMatch },
					{ $set: { reviewClaimedByUid: adminUid, reviewClaimedByUUID: session.uuid, reviewClaimedAt: now, editDateTime: now } },
					schemaInstance,
					collectionName,
					{ preserveError: true },
				)
				if (!updated.success || !updated.result) {
					continue
				}
				const mapped = mapDanmaku({ ...updated.result, _id: (updated.result as DanmakuDoc & { _id?: unknown })._id ?? candidate._id })
				await writeReviewLogService('danmaku', mapped.danmakuId, 'claim', adminUid, session.uuid)
				return { success: true, message: '领取弹幕成功', danmaku: mapped }
			} catch (error) {
				if (isDuplicateKey(error)) {
					return { success: false, message: '领取弹幕失败，已持有一条待审弹幕', danmaku: null }
				}
				throw error
			}
		}
		return { success: false, message: '领取弹幕失败，请重试', danmaku: null }
	} catch (error) {
		logging('ERROR', '随机领取待审弹幕失败', error, { adminUid })
		return { success: false, message: '领取弹幕时出错', danmaku: null }
	}
}

/**
 * 指定领取待审弹幕
 * @param request danmakuId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 领取结果
 */
export const claimReviewDanmakuByIdService = async (
	request: ReviewDanmakuByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewDanmakuClaimResponseDto> => {
	try {
		if (!request.danmakuId || !/^[a-f\d]{24}$/i.test(request.danmakuId)) {
			return { success: false, message: '指定领取失败，参数不合法', danmaku: null }
		}
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `指定领取失败，${session.message}`, danmaku: null }
		}
		const now = Date.now()
		try {
			const updated = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
				{ _id: request.danmakuId, ...unclaimedMatch },
				{ $set: { reviewClaimedByUid: adminUid, reviewClaimedByUUID: session.uuid, reviewClaimedAt: now, editDateTime: now } },
				DanmakuSchema.schemaInstance,
				DanmakuSchema.collectionName,
				{ preserveError: true },
			)
			if (!updated.success || !updated.result) {
				return { success: false, message: '指定领取失败，弹幕不可领取', danmaku: null }
			}
			const mapped = mapDanmaku({ ...updated.result, _id: request.danmakuId })
			await writeReviewLogService('danmaku', mapped.danmakuId, 'claim_by_id', adminUid, session.uuid)
			return { success: true, message: '指定领取弹幕成功', danmaku: mapped }
		} catch (error) {
			if (isDuplicateKey(error)) {
				return { success: false, message: '指定领取失败，已持有一条待审弹幕', danmaku: null }
			}
			throw error
		}
	} catch (error) {
		logging('ERROR', '指定领取待审弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '指定领取弹幕时出错', danmaku: null }
	}
}

/**
 * 退回已领取弹幕
 * @param request danmakuId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const releaseReviewDanmakuService = async (
	request: ReviewDanmakuByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `退回失败，${session.message}` }
		}
		const updated = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
			{ _id: request.danmakuId, pendingReview: true, reviewClaimedByUid: adminUid },
			{ $unset: CLAIM_UNSET, $set: { editDateTime: Date.now() } },
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '退回失败，仅领取人可退回' }
		}
		await writeReviewLogService('danmaku', request.danmakuId, 'release', adminUid, session.uuid)
		return { success: true, message: '退回普通池成功' }
	} catch (error) {
		logging('ERROR', '退回待审弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '退回弹幕时出错' }
	}
}

/**
 * 当前已领取弹幕
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns mine
 */
export const getReviewDanmakuMineService = async (adminUid: number, adminToken: string): Promise<ReviewDanmakuClaimResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取失败，${session.message}`, danmaku: null }
		}
		const result = await selectDataFromMongoDB<DanmakuDoc>(
			{ pendingReview: true, reviewClaimedByUid: adminUid },
			{},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		const danmaku = result.result?.[0] as (DanmakuDoc & { _id?: unknown }) | undefined
		if (!result.success || !danmaku) {
			return { success: true, message: '当前未领取弹幕', danmaku: null }
		}
		return { success: true, message: '获取已领取弹幕成功', danmaku: mapDanmaku(danmaku) }
	} catch (error) {
		logging('ERROR', '获取已领取弹幕失败', error, { adminUid })
		return { success: false, message: '获取已领取弹幕时出错', danmaku: null }
	}
}

/**
 * 通过待审弹幕
 * @param request danmakuId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const approveReviewDanmakuService = async (
	request: ReviewDanmakuByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `通过失败，${session.message}` }
		}
		const selected = await selectDataFromMongoDB<DanmakuDoc>(
			{ _id: request.danmakuId, pendingReview: true } as QueryType<DanmakuDoc>,
			{},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		const danmaku = selected.result?.[0]
		if (!selected.success || !danmaku) {
			return { success: false, message: '通过失败，弹幕不存在或非待审' }
		}
		const isHighlighted = danmaku.reviewHighlighted === true
		if (!isHighlighted && danmaku.reviewClaimedByUid !== adminUid) {
			return { success: false, message: '通过失败，须先领取该弹幕' }
		}
		const where = isHighlighted
			? { _id: request.danmakuId, pendingReview: true, reviewHighlighted: true }
			: { _id: request.danmakuId, pendingReview: true, reviewClaimedByUid: adminUid }
		const updated = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
			where,
			{
				$set: { pendingReview: false, reviewHighlighted: false, editDateTime: Date.now() },
				$unset: { ...CLAIM_UNSET, reviewHighlightedByUid: 1, reviewHighlightedAt: 1 },
			},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '通过失败，状态已变更' }
		}
		await writeReviewLogService('danmaku', request.danmakuId, 'approve', adminUid, session.uuid)
		return { success: true, message: '通过弹幕审核成功' }
	} catch (error) {
		logging('ERROR', '通过待审弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '通过弹幕时出错' }
	}
}

/**
 * 驳回待审弹幕
 * @param request danmakuId + reason
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const rejectReviewDanmakuService = async (
	request: RejectReviewDanmakuRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const reason = typeof request.reason === 'string' ? request.reason.trim() : ''
		if (!request.danmakuId || !reason || reason.length > 500) {
			return { success: false, message: '驳回失败，参数不合法' }
		}
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `驳回失败，${session.message}` }
		}
		const selected = await selectDataFromMongoDB<DanmakuDoc>(
			{ _id: request.danmakuId, pendingReview: true } as QueryType<DanmakuDoc>,
			{},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		const danmaku = selected.result?.[0] as (DanmakuDoc & { _id?: unknown }) | undefined
		if (!selected.success || !danmaku) {
			return { success: false, message: '驳回失败，弹幕不存在或非待审' }
		}
		if (danmaku.reviewHighlighted !== true && danmaku.reviewClaimedByUid !== adminUid) {
			return { success: false, message: '驳回失败，普通池仅领取人可驳回' }
		}

		const now = Date.now()
		const rejectFilter = danmaku.reviewHighlighted === true
			? { _id: request.danmakuId, pendingReview: true, reviewHighlighted: true }
			: { _id: request.danmakuId, pendingReview: true, reviewClaimedByUid: adminUid }

		const mongoSession = await mongoose.startSession()
		mongoSession.startTransaction()
		try {
			const taken = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
				rejectFilter,
				{ $set: { pendingReview: false, editDateTime: now } },
				DanmakuSchema.schemaInstance,
				DanmakuSchema.collectionName,
				{ session: mongoSession, preserveError: true },
			)
			if (!taken.success || !taken.result) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，状态已变更，请重试' }
			}

			const takenDoc = taken.result as DanmakuDoc & { _id?: unknown }
			// 保留原 _id，便于申诉恢复后 danmakuId 稳定
			const removed = {
				...takenDoc,
				_id: takenDoc._id ?? request.danmakuId,
				pendingReview: false,
				_operatorUUID_: session.uuid,
				_operatorUid_: adminUid,
				_reviewRejectReason_: reason,
				_reviewRejectedAt_: now,
				_reviewRejectedByUid_: adminUid,
				_reviewRejectedByUUID_: session.uuid,
				editDateTime: now,
			} as RemovedDanmakuDoc & { _id: unknown }
			const saved = await insertData2MongoDB(
				removed,
				RemovedDanmakuSchema.schemaInstance,
				RemovedDanmakuSchema.collectionName,
				{ session: mongoSession, preserveError: true },
			)
			if (!saved.success) {
				if (mongoSession.inTransaction()) {
					await mongoSession.abortTransaction()
				}
				mongoSession.endSession()
				return { success: false, message: '驳回失败，归档失败' }
			}
			const deleted = await deleteOneDataFromMongoDB<DanmakuDoc>(
				{ _id: request.danmakuId } as QueryType<DanmakuDoc>,
				DanmakuSchema.schemaInstance,
				DanmakuSchema.collectionName,
				{ session: mongoSession },
			)
			if (!deleted.success || !deleted.result?.deletedCount) {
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
			logging('ERROR', '驳回弹幕事务失败', error, { danmakuId: request.danmakuId })
			return { success: false, message: '驳回弹幕时出错' }
		}
		await writeReviewLogService('danmaku', request.danmakuId, 'reject', adminUid, session.uuid, { reason })
		return { success: true, message: '驳回弹幕成功' }
	} catch (error) {
		logging('ERROR', '驳回待审弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '驳回弹幕时出错' }
	}
}

/**
 * 弹幕移入高亮池
 * @param request danmakuId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const highlightReviewDanmakuService = async (
	request: ReviewDanmakuByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `高亮失败，${session.message}` }
		}
		const now = Date.now()
		const updated = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
			{ _id: request.danmakuId, pendingReview: true, reviewClaimedByUid: adminUid, reviewHighlighted: { $ne: true } },
			{
				$set: { reviewHighlighted: true, reviewHighlightedByUid: adminUid, reviewHighlightedAt: now, editDateTime: now },
				$unset: CLAIM_UNSET,
			},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '高亮失败，仅领取人可操作' }
		}
		await writeReviewLogService('danmaku', request.danmakuId, 'highlight', adminUid, session.uuid)
		return { success: true, message: '移入高亮池成功' }
	} catch (error) {
		logging('ERROR', '高亮弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '高亮弹幕时出错' }
	}
}

/**
 * 弹幕退出高亮池
 * @param request danmakuId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const unhighlightReviewDanmakuService = async (
	request: ReviewDanmakuByIdRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `取消高亮失败，${session.message}` }
		}
		const updated = await findOneAndUpdateWithOperators4MongoDB<DanmakuDoc>(
			{ _id: request.danmakuId, pendingReview: true, reviewHighlighted: true },
			{
				$set: { reviewHighlighted: false, editDateTime: Date.now() },
				$unset: { reviewHighlightedByUid: 1, reviewHighlightedAt: 1, ...CLAIM_UNSET },
			},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '取消高亮失败，弹幕不在高亮池' }
		}
		await writeReviewLogService('danmaku', request.danmakuId, 'unhighlight', adminUid, session.uuid)
		return { success: true, message: '已退回普通池' }
	} catch (error) {
		logging('ERROR', '取消高亮弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '取消高亮时出错' }
	}
}

/**
 * 弹幕高亮池列表
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 列表
 */
export const getReviewDanmakuHighlightListService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewDanmakuHighlightListResponseDto> => {
	try {
		const session = await assertAdmin(adminUid, adminToken)
		if (session.success === false) {
			return { success: false, message: `获取失败，${session.message}`, danmakusCount: 0, danmakus: [] }
		}
		const result = await selectDataFromMongoDB<DanmakuDoc>(
			{ pendingReview: true, reviewHighlighted: true },
			{},
			DanmakuSchema.schemaInstance,
			DanmakuSchema.collectionName,
		)
		const danmakus = (result.result ?? []).map(item => mapDanmaku(item as DanmakuDoc & { _id?: unknown }))
		return { success: true, message: '获取高亮池成功', danmakusCount: danmakus.length, danmakus }
	} catch (error) {
		logging('ERROR', '获取弹幕高亮池失败', error, { adminUid })
		return { success: false, message: '获取高亮池时出错', danmakusCount: 0, danmakus: [] }
	}
}
