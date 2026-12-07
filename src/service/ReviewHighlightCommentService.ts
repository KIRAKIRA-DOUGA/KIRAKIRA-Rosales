import { InferSchemaType } from 'mongoose'
import {
	DeleteReviewHighlightCommentRequestDto,
	EmitReviewHighlightCommentRequestDto,
	GetReviewHighlightCommentListRequestDto,
	ReviewHighlightCommentItemDto,
	ReviewHighlightCommentListResponseDto,
	ReviewHighlightTargetType,
	ReviewSimpleResponseDto,
	UpdateReviewHighlightCommentRequestDto,
} from '../controller/ReviewControllerDto.js'
import {
	deleteOneDataFromMongoDB,
	findOneAndUpdateWithOperators4MongoDB,
	insertData2MongoDB,
	selectDataFromMongoDB,
} from '../dbPool/DbClusterPool.js'
import { OrderByType, QueryType, SelectType } from '../dbPool/DbClusterPoolTypes.js'
import { DanmakuSchema } from '../dbPool/schema/DanmakuSchema.js'
import { ReviewHighlightCommentSchema } from '../dbPool/schema/ReviewHighlightCommentSchema.js'
import { VideoCommentSchema } from '../dbPool/schema/VideoCommentSchema.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'
import { checkUserTokenService, getUserUuid } from './UserService.js'

type HighlightCommentDoc = InferSchemaType<typeof ReviewHighlightCommentSchema.schemaInstance>
type VideoDoc = InferSchemaType<typeof VideoSchema.schemaInstance>
type VideoCommentDoc = InferSchemaType<typeof VideoCommentSchema.schemaInstance>
type DanmakuDoc = InferSchemaType<typeof DanmakuSchema.schemaInstance>

const TARGET_TYPES: ReviewHighlightTargetType[] = ['video', 'comment', 'danmaku']
const OBJECT_ID_RE = /^[a-f\d]{24}$/i
const MAX_TEXT_LENGTH = 2000

const isValidTargetType = (value: string): value is ReviewHighlightTargetType => (
	TARGET_TYPES.includes(value as ReviewHighlightTargetType)
)

const mapHighlightComment = (doc: HighlightCommentDoc & { _id?: unknown }): ReviewHighlightCommentItemDto => ({
	highlightCommentId: String(doc._id),
	targetType: doc.targetType as ReviewHighlightTargetType,
	targetId: doc.targetId,
	uid: doc.uid,
	UUID: doc.UUID,
	text: doc.text,
	createdAt: doc.createdAt,
	editDateTime: doc.editDateTime,
})

/**
 * 校验目标是否允许写入高亮意见（活库且待审）
 * @param targetType 对象类型
 * @param targetId 对象 ID
 * @returns 是否允许及失败原因
 */
const assertTargetAllowsHighlightCommentWrite = async (
	targetType: ReviewHighlightTargetType,
	targetId: string,
): Promise<{ allowed: true } | { allowed: false, message: string }> => {
	if (targetType === 'video') {
		const videoId = Number(targetId)
		if (!Number.isInteger(videoId) || videoId <= 0) {
			return { allowed: false, message: '目标视频 ID 不合法' }
		}
		const where: QueryType<VideoDoc> = { videoId, pendingReview: true }
		const select: SelectType<VideoDoc> = { videoId: 1 }
		const result = await selectDataFromMongoDB<VideoDoc>(where, select, VideoSchema.schemaInstance, VideoSchema.collectionName)
		if (!result.success || !result.result?.[0]) {
			return { allowed: false, message: '目标不可写意见（已终结或不存在）' }
		}
		return { allowed: true }
	}

	if (targetType === 'comment') {
		if (!targetId.trim()) {
			return { allowed: false, message: '目标评论路由不合法' }
		}
		const where: QueryType<VideoCommentDoc> = { commentRoute: targetId, pendingReview: true }
		const select: SelectType<VideoCommentDoc> = { commentRoute: 1 }
		const result = await selectDataFromMongoDB<VideoCommentDoc>(
			where,
			select,
			VideoCommentSchema.schemaInstance,
			VideoCommentSchema.collectionName,
		)
		if (!result.success || !result.result?.[0]) {
			return { allowed: false, message: '目标不可写意见（已终结或不存在）' }
		}
		return { allowed: true }
	}

	if (!OBJECT_ID_RE.test(targetId)) {
		return { allowed: false, message: '目标弹幕 ID 不合法' }
	}
	const where = { _id: targetId, pendingReview: true } as QueryType<DanmakuDoc>
	const select: SelectType<DanmakuDoc> = { videoId: 1 }
	const result = await selectDataFromMongoDB<DanmakuDoc>(where, select, DanmakuSchema.schemaInstance, DanmakuSchema.collectionName)
	if (!result.success || !result.result?.[0]) {
		return { allowed: false, message: '目标不可写意见（已终结或不存在）' }
	}
	return { allowed: true }
}

/**
 * 列出某目标的高亮意见（终结后仍可读）
 * @param request 列表请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 意见列表
 */
export const listReviewHighlightCommentService = async (
	request: GetReviewHighlightCommentListRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewHighlightCommentListResponseDto> => {
	try {
		if (!isValidTargetType(request.targetType) || !request.targetId?.trim()) {
			return { success: false, message: '获取高亮意见失败，参数不合法', commentsCount: 0, comments: [] }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '获取高亮意见失败，用户校验未通过', commentsCount: 0, comments: [] }
		}

		const where: QueryType<HighlightCommentDoc> = {
			targetType: request.targetType,
			targetId: request.targetId.trim(),
		}
		const sort: OrderByType<HighlightCommentDoc> = { createdAt: -1 }
		const result = await selectDataFromMongoDB<HighlightCommentDoc>(
			where,
			{},
			ReviewHighlightCommentSchema.schemaInstance,
			ReviewHighlightCommentSchema.collectionName,
			undefined,
			sort,
		)
		if (!result.success || !result.result) {
			return { success: false, message: '获取高亮意见失败', commentsCount: 0, comments: [] }
		}

		const comments = result.result.map(item => mapHighlightComment(item as HighlightCommentDoc & { _id?: unknown }))
		return { success: true, message: '获取高亮意见成功', commentsCount: comments.length, comments }
	} catch (error) {
		logging('ERROR', '获取高亮意见失败', error, { adminUid, request })
		return { success: false, message: '获取高亮意见时出错', commentsCount: 0, comments: [] }
	}
}

/**
 * 发表高亮意见
 * @param request 发表请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const emitReviewHighlightCommentService = async (
	request: EmitReviewHighlightCommentRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const text = request.text?.trim() ?? ''
		if (!isValidTargetType(request.targetType) || !request.targetId?.trim()) {
			return { success: false, message: '发表高亮意见失败，参数不合法' }
		}
		if (!text || text.length > MAX_TEXT_LENGTH) {
			return { success: false, message: '发表高亮意见失败，正文不合法' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '发表高亮意见失败，用户校验未通过' }
		}

		const uuid = await getUserUuid(adminUid)
		if (!uuid) {
			return { success: false, message: '发表高亮意见失败，无法获取用户 UUID' }
		}

		const writable = await assertTargetAllowsHighlightCommentWrite(request.targetType, request.targetId.trim())
		if (writable.allowed === false) {
			return { success: false, message: writable.message }
		}

		const now = Date.now()
		const doc: HighlightCommentDoc = {
			targetType: request.targetType,
			targetId: request.targetId.trim(),
			uid: adminUid,
			UUID: uuid,
			text,
			createdAt: now,
			editDateTime: now,
		}
		const inserted = await insertData2MongoDB(
			doc,
			ReviewHighlightCommentSchema.schemaInstance,
			ReviewHighlightCommentSchema.collectionName,
		)
		if (!inserted.success) {
			return { success: false, message: '发表高亮意见失败' }
		}
		return { success: true, message: '发表高亮意见成功' }
	} catch (error) {
		logging('ERROR', '发表高亮意见失败', error, { adminUid, request })
		return { success: false, message: '发表高亮意见时出错' }
	}
}

/**
 * 更新高亮意见（仅作者本人）
 * @param request 更新请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const updateReviewHighlightCommentService = async (
	request: UpdateReviewHighlightCommentRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		const text = request.text?.trim() ?? ''
		if (!request.highlightCommentId || !OBJECT_ID_RE.test(request.highlightCommentId)) {
			return { success: false, message: '更新高亮意见失败，ID 不合法' }
		}
		if (!text || text.length > MAX_TEXT_LENGTH) {
			return { success: false, message: '更新高亮意见失败，正文不合法' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '更新高亮意见失败，用户校验未通过' }
		}

		const existing = await selectDataFromMongoDB<HighlightCommentDoc>(
			{ _id: request.highlightCommentId } as QueryType<HighlightCommentDoc>,
			{},
			ReviewHighlightCommentSchema.schemaInstance,
			ReviewHighlightCommentSchema.collectionName,
		)
		const comment = existing.result?.[0] as (HighlightCommentDoc & { _id?: unknown }) | undefined
		if (!existing.success || !comment) {
			return { success: false, message: '更新高亮意见失败，记录不存在' }
		}
		if (comment.uid !== adminUid) {
			return { success: false, message: '更新高亮意见失败，仅作者本人可修改' }
		}

		const writable = await assertTargetAllowsHighlightCommentWrite(
			comment.targetType as ReviewHighlightTargetType,
			comment.targetId,
		)
		if (writable.allowed === false) {
			return { success: false, message: writable.message }
		}

		const updated = await findOneAndUpdateWithOperators4MongoDB<HighlightCommentDoc>(
			{ _id: request.highlightCommentId, uid: adminUid },
			{ $set: { text, editDateTime: Date.now() } },
			ReviewHighlightCommentSchema.schemaInstance,
			ReviewHighlightCommentSchema.collectionName,
		)
		if (!updated.success || !updated.result) {
			return { success: false, message: '更新高亮意见失败' }
		}
		return { success: true, message: '更新高亮意见成功' }
	} catch (error) {
		logging('ERROR', '更新高亮意见失败', error, { adminUid, highlightCommentId: request.highlightCommentId })
		return { success: false, message: '更新高亮意见时出错' }
	}
}

/**
 * 删除高亮意见（作者本人或任意审核管理员）
 * @param request 删除请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const deleteReviewHighlightCommentService = async (
	request: DeleteReviewHighlightCommentRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.highlightCommentId || !OBJECT_ID_RE.test(request.highlightCommentId)) {
			return { success: false, message: '删除高亮意见失败，ID 不合法' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '删除高亮意见失败，用户校验未通过' }
		}

		const existing = await selectDataFromMongoDB<HighlightCommentDoc>(
			{ _id: request.highlightCommentId } as QueryType<HighlightCommentDoc>,
			{},
			ReviewHighlightCommentSchema.schemaInstance,
			ReviewHighlightCommentSchema.collectionName,
		)
		const comment = existing.result?.[0] as (HighlightCommentDoc & { _id?: unknown }) | undefined
		if (!existing.success || !comment) {
			return { success: false, message: '删除高亮意见失败，记录不存在' }
		}

		const writable = await assertTargetAllowsHighlightCommentWrite(
			comment.targetType as ReviewHighlightTargetType,
			comment.targetId,
		)
		if (writable.allowed === false) {
			return { success: false, message: writable.message }
		}

		const deleted = await deleteOneDataFromMongoDB<HighlightCommentDoc>(
			{ _id: request.highlightCommentId } as QueryType<HighlightCommentDoc>,
			ReviewHighlightCommentSchema.schemaInstance,
			ReviewHighlightCommentSchema.collectionName,
		)
		if (!deleted.success || !deleted.result?.deletedCount) {
			return { success: false, message: '删除高亮意见失败' }
		}
		return { success: true, message: '删除高亮意见成功' }
	} catch (error) {
		logging('ERROR', '删除高亮意见失败', error, { adminUid, highlightCommentId: request.highlightCommentId })
		return { success: false, message: '删除高亮意见时出错' }
	}
}
