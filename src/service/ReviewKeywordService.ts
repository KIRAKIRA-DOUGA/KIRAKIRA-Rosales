import { InferSchemaType } from 'mongoose'
import {
	CreateReviewKeywordRequestDto,
	DeleteReviewKeywordRequestDto,
	ReviewKeywordItemDto,
	ReviewKeywordListResponseDto,
	ReviewSimpleResponseDto,
	UpdateReviewKeywordRequestDto,
} from '../controller/ReviewControllerDto.js'
import {
	deleteOneDataFromMongoDB,
	findOneAndUpdateWithOperators4MongoDB,
	insertData2MongoDB,
	selectDataFromMongoDB,
} from '../dbPool/DbClusterPool.js'
import { QueryType, SelectType } from '../dbPool/DbClusterPoolTypes.js'
import { ReviewKeywordSchema } from '../dbPool/schema/ReviewKeywordSchema.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'
import { checkUserTokenService, getUserUuid } from './UserService.js'

type ReviewKeywordDoc = InferSchemaType<typeof ReviewKeywordSchema.schemaInstance>
type VideoDoc = InferSchemaType<typeof VideoSchema.schemaInstance>

/**
 * 规范化关键词或待匹配文本
 * @param value 原文
 * @returns trim + 小写
 */
export const normalizeReviewKeywordText = (value: string): string => value.trim().toLowerCase()

/**
 * 校验关键词长度（trim 后）
 * @param keyword 原文
 * @returns 是否合法
 */
const isValidKeywordLength = (keyword: string): boolean => {
	const normalized = normalizeReviewKeywordText(keyword)
	return normalized.length >= 2
}

const mapKeywordItem = (doc: ReviewKeywordDoc & { _id?: unknown }): ReviewKeywordItemDto => ({
	keywordId: String(doc._id),
	keyword: doc.keyword,
	enabled: doc.enabled === true,
	createdByUid: doc.createdByUid,
	editDateTime: doc.editDateTime,
})

/**
 * 加载启用中的审核关键词
 * @returns 规范化后的关键词列表
 */
export const loadEnabledReviewKeywordsService = async (): Promise<string[]> => {
	const { collectionName, schemaInstance } = ReviewKeywordSchema
	const where: QueryType<ReviewKeywordDoc> = { enabled: true }
	const select: SelectType<ReviewKeywordDoc> = { keyword: 1 }
	const result = await selectDataFromMongoDB<ReviewKeywordDoc>(where, select, schemaInstance, collectionName)
	if (!result.success || !result.result) {
		return []
	}
	return result.result.map(item => item.keyword).filter(Boolean)
}

/**
 * 匹配文本命中的启用关键词
 * @param text 用户文本
 * @returns 命中的关键词列表（可能为空）
 */
export const matchReviewKeywordsService = async (text: string): Promise<string[]> => {
	const normalizedText = normalizeReviewKeywordText(text)
	if (!normalizedText) {
		return []
	}
	const keywords = await loadEnabledReviewKeywordsService()
	return keywords.filter(keyword => normalizedText.includes(keyword))
}

/**
 * 校验目标视频是否允许发送评论/弹幕（活库且已过审）
 * @param videoId 视频 ID
 * @returns 是否允许及失败原因
 */
export const assertVideoAllowsCommentOrDanmakuService = async (
	videoId: number,
): Promise<{ allowed: true } | { allowed: false, message: string }> => {
	const { collectionName, schemaInstance } = VideoSchema
	const where: QueryType<VideoDoc> = { videoId }
	const select: SelectType<VideoDoc> = { videoId: 1, pendingReview: 1 }
	const result = await selectDataFromMongoDB<VideoDoc>(where, select, schemaInstance, collectionName)
	const video = result.result?.[0]
	if (!result.success || !video) {
		return { allowed: false, message: '视频不存在或不可用' }
	}
	if (video.pendingReview === true) {
		return { allowed: false, message: '视频审核中，暂不可评论/发弹幕' }
	}
	return { allowed: true }
}

/**
 * 列出审核关键词
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 关键词列表
 */
export const listReviewKeywordService = async (
	adminUid: number,
	adminToken: string,
): Promise<ReviewKeywordListResponseDto> => {
	try {
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '获取关键词失败，用户校验未通过', keywordsCount: 0, keywords: [] }
		}

		const { collectionName, schemaInstance } = ReviewKeywordSchema
		const result = await selectDataFromMongoDB<ReviewKeywordDoc>({}, {}, schemaInstance, collectionName)
		if (!result.success || !result.result) {
			return { success: false, message: '获取关键词失败', keywordsCount: 0, keywords: [] }
		}

		const keywords = result.result.map(item => mapKeywordItem(item as ReviewKeywordDoc & { _id?: unknown }))
		return {
			success: true,
			message: '获取关键词成功',
			keywordsCount: keywords.length,
			keywords,
		}
	} catch (error) {
		logging('ERROR', '获取审核关键词列表失败', error, { adminUid })
		return { success: false, message: '获取关键词时出错', keywordsCount: 0, keywords: [] }
	}
}

/**
 * 创建审核关键词
 * @param request 创建请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const createReviewKeywordService = async (
	request: CreateReviewKeywordRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!isValidKeywordLength(request.keyword ?? '')) {
			return { success: false, message: '创建关键词失败，长度至少为 2' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '创建关键词失败，用户校验未通过' }
		}
		const uuid = await getUserUuid(adminUid)
		if (!uuid) {
			return { success: false, message: '创建关键词失败，UUID 不存在' }
		}

		const normalized = normalizeReviewKeywordText(request.keyword)
		const now = Date.now()
		const doc: ReviewKeywordDoc = {
			keyword: normalized,
			enabled: true,
			createdByUid: adminUid,
			createdByUUID: uuid,
			editDateTime: now,
		}

		try {
			const inserted = await insertData2MongoDB(doc, ReviewKeywordSchema.schemaInstance, ReviewKeywordSchema.collectionName)
			if (!inserted.success) {
				return { success: false, message: '创建关键词失败' }
			}
			return { success: true, message: '创建关键词成功' }
		} catch (error) {
			const code = error && typeof error === 'object' ? (error as { code?: number }).code : undefined
			if (code === 11000) {
				return { success: false, message: '创建关键词失败，关键词已存在' }
			}
			throw error
		}
	} catch (error) {
		logging('ERROR', '创建审核关键词失败', error, { adminUid })
		return { success: false, message: '创建关键词时出错' }
	}
}

/**
 * 更新审核关键词（启停或修正）
 * @param request 更新请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const updateReviewKeywordService = async (
	request: UpdateReviewKeywordRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.keywordId || !/^[a-f\d]{24}$/i.test(request.keywordId)) {
			return { success: false, message: '更新关键词失败，ID 不合法' }
		}
		if (request.enabled === undefined && request.keyword === undefined) {
			return { success: false, message: '更新关键词失败，无有效变更' }
		}
		if (request.keyword !== undefined && !isValidKeywordLength(request.keyword)) {
			return { success: false, message: '更新关键词失败，长度至少为 2' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '更新关键词失败，用户校验未通过' }
		}

		const setData: Record<string, unknown> = { editDateTime: Date.now() }
		if (request.enabled !== undefined) {
			setData.enabled = request.enabled === true
		}
		if (request.keyword !== undefined) {
			setData.keyword = normalizeReviewKeywordText(request.keyword)
		}

		try {
			const updated = await findOneAndUpdateWithOperators4MongoDB<ReviewKeywordDoc>(
				{ _id: request.keywordId },
				{ $set: setData },
				ReviewKeywordSchema.schemaInstance,
				ReviewKeywordSchema.collectionName,
				{ preserveError: true },
			)
			if (!updated.success || !updated.result) {
				return { success: false, message: '更新关键词失败，记录不存在' }
			}
			return { success: true, message: '更新关键词成功' }
		} catch (error) {
			const code = error && typeof error === 'object' ? (error as { code?: number }).code : undefined
			if (code === 11000) {
				return { success: false, message: '更新关键词失败，关键词已存在' }
			}
			throw error
		}
	} catch (error) {
		logging('ERROR', '更新审核关键词失败', error, { adminUid, keywordId: request.keywordId })
		return { success: false, message: '更新关键词时出错' }
	}
}

/**
 * 删除审核关键词
 * @param request 删除请求
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 操作结果
 */
export const deleteReviewKeywordService = async (
	request: DeleteReviewKeywordRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<ReviewSimpleResponseDto> => {
	try {
		if (!request.keywordId || !/^[a-f\d]{24}$/i.test(request.keywordId)) {
			return { success: false, message: '删除关键词失败，ID 不合法' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '删除关键词失败，用户校验未通过' }
		}

		const deleted = await deleteOneDataFromMongoDB<ReviewKeywordDoc>(
			{ _id: request.keywordId } as QueryType<ReviewKeywordDoc>,
			ReviewKeywordSchema.schemaInstance,
			ReviewKeywordSchema.collectionName,
		)
		if (!deleted.success || !deleted.result?.deletedCount) {
			return { success: false, message: '删除关键词失败，记录不存在' }
		}
		return { success: true, message: '删除关键词成功' }
	} catch (error) {
		logging('ERROR', '删除审核关键词失败', error, { adminUid, keywordId: request.keywordId })
		return { success: false, message: '删除关键词时出错' }
	}
}
