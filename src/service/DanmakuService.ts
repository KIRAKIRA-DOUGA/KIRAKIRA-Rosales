import mongoose, { InferSchemaType, PipelineStage } from 'mongoose'
import {
	DeleteDanmakuRequestDto,
	DeleteDanmakuResponseDto,
	EmitDanmakuRequestDto,
	EmitDanmakuResponseDto,
	GetDanmakuByKvidDto,
	GetDanmakuByKvidRequestDto,
	GetDanmakuByKvidResponseDto,
	GetSelfDanmakuListRequestDto,
	GetSelfDanmakuListResponseDto,
	SelfDanmakuItemDto,
} from '../controller/DanmakuControllerDto.js'
import { deleteOneDataFromMongoDB, insertData2MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { QueryType } from '../dbPool/DbClusterPoolTypes.js'
import { DanmakuSchema, RemovedDanmakuSchema } from '../dbPool/schema/DanmakuSchema.js'
import { checkUserTokenByUuidService, checkUserTokenService, getUserUid, getUserUuid } from './UserService.js'
import { buildBlockListMongooseFilter } from './BlockService.js'
import { checkVideoBlockedByKvidService } from './VideoService.js'
import { logging } from './loggingService.js'
import { assertVideoAllowsCommentOrDanmakuService, matchReviewKeywordsService } from './ReviewKeywordService.js'
import { writeReviewLogService } from './ReviewService.js'

/**
 * 用户发送弹幕
 * @param emitDanmakuRequest 用户发送的弹幕数据
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 用户发送弹幕的结果
 */
export const emitDanmakuService = async (emitDanmakuRequest: EmitDanmakuRequestDto, uuid: string, token: string): Promise<EmitDanmakuResponseDto> => {
	try {
		if (!checkEmitDanmakuRequest(emitDanmakuRequest)) {
			logging('ERROR', '弹幕发送失败，弹幕数据校验未通过：', undefined, { emitDanmakuRequest, uuid })
			return { success: false, message: '弹幕发送失败，弹幕数据错误' }
		}

		const { videoId } = emitDanmakuRequest
		const uid = await getUserUid(uuid)
		if (!uid) {
			logging('ERROR', '弹幕发送失败，用户ID不存在', undefined, { emitDanmakuRequest, uuid })
			return { success: false, message: '弹幕发送失败，用户ID不存在' }
		}
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '弹幕发送失败，用户校验未通过', undefined, { emitDanmakuRequest, uuid })
			return { success: false, message: '弹幕发送失败，用户校验未通过' }
		}

		// 检查视频是否被屏蔽
		const selectorUuid = uuid
		const selectorToken = token
		const checkVideoBlockedResult = await checkVideoBlockedByKvidService(videoId, selectorUuid, selectorToken)
		if (!checkVideoBlockedResult.success) {
			logging('ERROR', '弹幕发送失败，检查视频是否被屏蔽失败', undefined, { uid })
			return { success: false, message: '弹幕发送失败，检查视频是否被屏蔽失败' }
		}

		if (checkVideoBlockedResult.isBlockedByOther) {
			logging('ERROR', '弹幕发送失败，用户被其他用户屏蔽', undefined, { uid })
			return { success: false, message: '弹幕发送失败，用户被其他用户屏蔽' }
		}
		if (checkVideoBlockedResult.isBlocked) {
			logging('ERROR', '弹幕发送失败，用户已屏蔽上传者', undefined, { uid })
			return { success: false, message: '弹幕发送失败，用户已屏蔽上传者' }
		}

		const videoAllow = await assertVideoAllowsCommentOrDanmakuService(videoId)
		if (videoAllow.allowed === false) {
			logging('ERROR', '弹幕发送失败，目标视频不可发弹幕', undefined, { videoId, uuid })
			return { success: false, message: videoAllow.message }
		}

		const matchedKeywords = await matchReviewKeywordsService(emitDanmakuRequest.text)
		const pendingReview = matchedKeywords.length > 0

		const { collectionName, schemaInstance } = DanmakuSchema
		type Danmaku = InferSchemaType<typeof schemaInstance>
		const nowDate = new Date().getTime()
		const danmaku: Danmaku = {
			UUID: uuid,
			uid,
			...emitDanmakuRequest,
			pendingReview,
			reviewHighlighted: false,
			reviewMatchedKeywords: matchedKeywords,
			editDateTime: nowDate,
		}
		try {
			const insertData2MongoDBResult = await insertData2MongoDB(danmaku, schemaInstance, collectionName)
			if (insertData2MongoDBResult && insertData2MongoDBResult.success) {
				if (pendingReview) {
					const insertedId = insertData2MongoDBResult.result?.[0]?._id
					await writeReviewLogService(
						'danmaku',
						String(insertedId ?? ''),
						'keyword_hit',
						uid,
						uuid,
						{ keywords: matchedKeywords },
					)
				}
				return {
					success: true,
					message: pendingReview ? '弹幕已提交审核' : '弹幕发送成功！',
					danmaku: emitDanmakuRequest,
				}
			}
		} catch (error) {
			logging('ERROR', '弹幕发送失败，无法存储到 MongoDB', error, { emitDanmakuRequest, uuid })
			return { success: false, message: '弹幕发送失败，存储弹幕数据失败' }
		}
	} catch (error) {
		logging('ERROR', '弹幕发送失败，错误信息：', error, { emitDanmakuRequest, uuid })
		return { success: false, message: '弹幕发送失败，未知原因' }
	}
}

/**
 * 根据 kvid 获取视频弹幕列表
 * @param getDanmakuByKvidRequest 请求弹幕列表的查询参数
 * @returns 视频的弹幕列表
 */
export const getDanmakuListByKvidService = async (getDanmakuByKvidRequest: GetDanmakuByKvidRequestDto, uid?: number, uuid?: string, userDataBootstrapHint?: string): Promise<GetDanmakuByKvidResponseDto> => {
	try {
		if (!checkGetDanmakuByKvidRequest(getDanmakuByKvidRequest)) {
			logging('ERROR', '获取弹幕列表失败，数据校验失败', undefined, getDanmakuByKvidRequest)
			return { success: false, message: '获取弹幕列表失败，数据校验失败' }
		}

		const { videoId } = getDanmakuByKvidRequest
		const { collectionName, schemaInstance } = DanmakuSchema
		type Danmaku = InferSchemaType<typeof schemaInstance>

		try {
			const blockListFilter = await buildBlockListMongooseFilter(
				[
					{
						attr: 'UUID',
						category: 'block-uuid',
					},
					{
						attr: 'UUID',
						category: 'hide-uuid',
					},
					{
						attr: 'text',
						category: 'keyword',
					},
					{
						attr: 'text',
						category: 'regex',
					},
				],
				{ uid, uuid, userDataBootstrapHint },
			)

			const visibilityMatch = uid
				? {
					videoId,
					$or: [
						{ pendingReview: { $nin: [true] } },
						{ uid, pendingReview: true },
					],
				}
				: {
					videoId,
					pendingReview: { $nin: [true] },
				}

			const getDanmakuPipeline: PipelineStage[] = [
				{
					$match: visibilityMatch,
				},
				...blockListFilter.filter,
				{
					$sort: {
						editDateTime: 1, // 按 editDateTime 升序排序
					},
				},
				{
					$project: {
						videoId: 1,
						UUID: 1,
						uid: 1,
						time: 1,
						text: 1,
						color: 1,
						fontSize: 1,
						mode: 1,
						enableRainbow: 1,
						editDateTime: 1,
						pendingReview: 1,
						...blockListFilter.additionalFields, // 黑名单过滤器的额外字段
					},
				},
			]

			const danmakuResult = await selectDataByAggregateFromMongoDB<Danmaku>(schemaInstance, collectionName, getDanmakuPipeline)

			if (!danmakuResult.success) {
				logging('ERROR', '获取弹幕列表失败，查询失败或结果为空：', undefined, getDanmakuByKvidRequest)
				return { success: false, message: '获取弹幕列表失败，查询失败' }
			}

			const danmakuList = danmakuResult.result?.map(danmaku => {
				const fontSize = ['small', 'medium', 'large'].includes(danmaku.fontSize) ? danmaku.fontSize : 'medium'
				return { ...danmaku, uuid: danmaku.UUID, fontSize } as GetDanmakuByKvidDto
			})

			if (danmakuList && danmakuList.length > 0) {
				return { success: true, message: '获取弹幕列表成功', danmaku: danmakuList }
			} else {
				return { success: true, message: '弹幕列表为空', danmaku: [] }
			}
		} catch (error) {
			logging('ERROR', '获取弹幕列表失败，查询失败：', error, getDanmakuByKvidRequest)
			return { success: false, message: '获取弹幕列表失败，查询失败' }
		}
	} catch (error) {
		logging('ERROR', '获取弹幕列表失败，错误信息：', error, getDanmakuByKvidRequest)
		return { success: false, message: '获取弹幕列表失败，未知原因' }
	}
}

/**
 * 校验用户发送的弹幕的请求载荷
 * @param emitDanmakuRequest 用户发送的弹幕数据
 * @returns 校验结果，合法返回 true，不合法返回 false
 */
const checkEmitDanmakuRequest = (emitDanmakuRequest: EmitDanmakuRequestDto): boolean => {
	const hexColorRegex = /^([0-9A-F]{3}([0-9A-F]{1})?|[0-9A-F]{6}([0-9A-F]{2})?)$/i
	if (!emitDanmakuRequest.color || !(hexColorRegex.test(emitDanmakuRequest.color))) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：颜色为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}
	if (emitDanmakuRequest.enableRainbow === undefined || emitDanmakuRequest.enableRainbow === null) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：是否启用彩虹弹幕为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}
	if (!emitDanmakuRequest.fontSize || !(['small', 'medium', 'large'].includes(emitDanmakuRequest.fontSize))) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：字体大小为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}
	if (!emitDanmakuRequest.mode || !(['ltr', 'rtl', 'top', 'bottom'].includes(emitDanmakuRequest.mode))) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：弹幕模式为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}
	if (!emitDanmakuRequest.text || emitDanmakuRequest.time === undefined || emitDanmakuRequest.time === null || !emitDanmakuRequest.videoId) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：必要的请求参数为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}

	return true
}

/**
 * 校验获取弹幕列表的请求载荷
 * @param getDanmakuByKvidRequest 用户请求弹幕列表的请求载荷
 * @returns 校验结果，合法返回 true，不合法返回 false
 */
/**
 * 归档并删除一条活库弹幕（普通删除分叉，不写驳回字段）
 * @param danmakuId 弹幕 ID
 * @param operatorUid 操作者 UID
 * @param operatorUUID 操作者 UUID
 * @param onlyOwnerUid 若指定则仅允许该作者删除
 * @returns 删除结果
 */
const archiveAndDeleteDanmaku = async (
	danmakuId: string,
	operatorUid: number,
	operatorUUID: string,
	onlyOwnerUid?: number,
): Promise<DeleteDanmakuResponseDto> => {
	if (!/^[a-f\d]{24}$/i.test(danmakuId)) {
		return { success: false, message: '删除弹幕失败，ID 不合法' }
	}

	const { collectionName, schemaInstance } = DanmakuSchema
	type Danmaku = InferSchemaType<typeof schemaInstance>
	type RemovedDanmaku = InferSchemaType<typeof RemovedDanmakuSchema.schemaInstance>

	const where: QueryType<Danmaku> = { _id: danmakuId } as QueryType<Danmaku>
	const selected = await selectDataFromMongoDB<Danmaku>(where, {}, schemaInstance, collectionName)
	const danmaku = selected.result?.[0] as (Danmaku & { _id?: unknown }) | undefined
	if (!selected.success || !danmaku) {
		return { success: false, message: '删除弹幕失败，弹幕不存在' }
	}
	if (onlyOwnerUid !== undefined && danmaku.uid !== onlyOwnerUid) {
		return { success: false, message: '删除弹幕失败，只能删除自己的弹幕' }
	}

	const now = Date.now()
	const session = await mongoose.startSession()
	session.startTransaction()
	try {
		const forArchive = { ...danmaku }
		delete forArchive._id
		const removed: RemovedDanmaku = {
			...forArchive,
			_operatorUUID_: operatorUUID,
			_operatorUid_: operatorUid,
			editDateTime: now,
		}
		const saved = await insertData2MongoDB(removed, RemovedDanmakuSchema.schemaInstance, RemovedDanmakuSchema.collectionName, { session })
		if (!saved.success) {
			if (session.inTransaction()) {
				await session.abortTransaction()
			}
			session.endSession()
			return { success: false, message: '删除弹幕失败，归档失败' }
		}

		const deleted = await deleteOneDataFromMongoDB<Danmaku>(where, schemaInstance, collectionName, { session })
		if (!deleted.success || !deleted.result?.deletedCount) {
			if (session.inTransaction()) {
				await session.abortTransaction()
			}
			session.endSession()
			return { success: false, message: '删除弹幕失败，删除活文档失败' }
		}

		await session.commitTransaction()
		session.endSession()
		return { success: true, message: '删除弹幕成功' }
	} catch (error) {
		if (session.inTransaction()) {
			await session.abortTransaction()
		}
		session.endSession()
		logging('ERROR', '删除弹幕事务失败', error, { danmakuId, operatorUid })
		return { success: false, message: '删除弹幕时出错' }
	}
}

/**
 * 管理员删除弹幕（无视审核状态）
 * @param request 含 danmakuId
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @returns 删除结果
 */
export const adminDeleteDanmakuService = async (
	request: DeleteDanmakuRequestDto,
	adminUid: number,
	adminToken: string,
): Promise<DeleteDanmakuResponseDto> => {
	try {
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '删除弹幕失败，用户校验未通过' }
		}
		const adminUUID = await getUserUuid(adminUid)
		if (!adminUUID) {
			return { success: false, message: '删除弹幕失败，UUID 不存在' }
		}
		return await archiveAndDeleteDanmaku(request.danmakuId, adminUid, adminUUID)
	} catch (error) {
		logging('ERROR', '管理员删除弹幕失败', error, { adminUid, danmakuId: request.danmakuId })
		return { success: false, message: '删除弹幕时出错' }
	}
}

/**
 * 作者删除自己的弹幕（无视审核状态）
 * @param request 含 danmakuId
 * @param uid 用户 UID
 * @param token 用户 token
 * @returns 删除结果
 */
export const deleteSelfDanmakuService = async (
	request: DeleteDanmakuRequestDto,
	uid: number,
	token: string,
): Promise<DeleteDanmakuResponseDto> => {
	try {
		if (!(await checkUserTokenService(uid, token)).success) {
			return { success: false, message: '删除弹幕失败，用户校验未通过' }
		}
		const uuid = await getUserUuid(uid)
		if (!uuid) {
			return { success: false, message: '删除弹幕失败，UUID 不存在' }
		}
		return await archiveAndDeleteDanmaku(request.danmakuId, uid, uuid, uid)
	} catch (error) {
		logging('ERROR', '作者删除弹幕失败', error, { uid, danmakuId: request.danmakuId })
		return { success: false, message: '删除弹幕时出错' }
	}
}

/**
 * 获取本人弹幕三态列表（过审 + 待审 + 审核驳回）
 * @param request 分页
 * @param uid 用户 UID
 * @param token 用户 token
 * @returns 三态列表
 */
export const getSelfDanmakuListService = async (
	request: GetSelfDanmakuListRequestDto,
	uid: number,
	token: string,
): Promise<GetSelfDanmakuListResponseDto> => {
	try {
		if (!(await checkUserTokenService(uid, token)).success) {
			return { success: false, message: '获取我的弹幕失败，用户校验未通过', danmakuCount: 0, danmaku: [] }
		}

		const page = request.page && request.page > 0 ? request.page : 1
		const pageSize = request.pageSize && request.pageSize > 0 ? Math.min(request.pageSize, 50) : 20

		const { collectionName, schemaInstance } = DanmakuSchema
		type Danmaku = InferSchemaType<typeof schemaInstance>
		type RemovedDanmaku = InferSchemaType<typeof RemovedDanmakuSchema.schemaInstance>

		const liveResult = await selectDataFromMongoDB<Danmaku>(
			{ uid } as QueryType<Danmaku>,
			{},
			schemaInstance,
			collectionName,
		)
		const removedResult = await selectDataFromMongoDB<RemovedDanmaku>(
			{
				uid,
				_reviewRejectReason_: { $exists: true, $nin: [null, ''] },
			} as QueryType<RemovedDanmaku>,
			{},
			RemovedDanmakuSchema.schemaInstance,
			RemovedDanmakuSchema.collectionName,
		)

		const liveItems: SelfDanmakuItemDto[] = (liveResult.result ?? []).map(item => {
			const row = item as Danmaku & { _id?: unknown }
			return {
				danmakuId: String(row._id),
				videoId: row.videoId,
				uid: row.uid,
				UUID: row.UUID,
				time: row.time,
				text: row.text,
				color: row.color,
				fontSize: row.fontSize as GetDanmakuByKvidDto['fontSize'],
				mode: row.mode as GetDanmakuByKvidDto['mode'],
				enableRainbow: row.enableRainbow === true,
				editDateTime: row.editDateTime,
				reviewState: row.pendingReview === true ? 'pending' : 'approved',
			}
		})

		const rejectedItems: SelfDanmakuItemDto[] = (removedResult.result ?? []).map(item => {
			const row = item as RemovedDanmaku & { _id?: unknown }
			return {
				danmakuId: String(row._id),
				videoId: row.videoId,
				uid: row.uid,
				UUID: row.UUID,
				time: row.time,
				text: row.text,
				color: row.color,
				fontSize: row.fontSize as GetDanmakuByKvidDto['fontSize'],
				mode: row.mode as GetDanmakuByKvidDto['mode'],
				enableRainbow: row.enableRainbow === true,
				editDateTime: row.editDateTime,
				reviewState: 'rejected',
				reviewRejectReason: row._reviewRejectReason_ ?? undefined,
				reviewRejectedAt: row._reviewRejectedAt_ ?? undefined,
			}
		})

		const merged = [...liveItems, ...rejectedItems].sort((a, b) => {
			const timeA = a.reviewState === 'rejected' ? (a.reviewRejectedAt ?? a.editDateTime) : a.editDateTime
			const timeB = b.reviewState === 'rejected' ? (b.reviewRejectedAt ?? b.editDateTime) : b.editDateTime
			return timeB - timeA
		})

		const start = (page - 1) * pageSize
		const pageItems = merged.slice(start, start + pageSize)
		return {
			success: true,
			message: '获取我的弹幕成功',
			danmakuCount: merged.length,
			danmaku: pageItems,
		}
	} catch (error) {
		logging('ERROR', '获取我的弹幕列表失败', error, { uid })
		return { success: false, message: '获取我的弹幕时出错', danmakuCount: 0, danmaku: [] }
	}
}

const checkGetDanmakuByKvidRequest = (getDanmakuByKvidRequest: GetDanmakuByKvidRequestDto): boolean => {
	// TODO 可能需要增加增加更多验证用来判断当前视频是否是一个已经存在的视频
	return (getDanmakuByKvidRequest.videoId !== undefined && getDanmakuByKvidRequest.videoId !== null)
}
