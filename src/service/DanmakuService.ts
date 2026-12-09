import { InferSchemaType, PipelineStage } from 'mongoose'
import { EmitDanmakuRequestDto, EmitDanmakuResponseDto, GetDanmakuByKvidDto, GetDanmakuByKvidRequestDto, GetDanmakuByKvidResponseDto } from '../controller/DanmakuControllerDto.js'
import { insertData2MongoDB, selectDataByAggregateFromMongoDB } from '../dbPool/DbClusterPool.js'
import { QueryType } from '../dbPool/DbClusterPoolTypes.js'
import { DanmakuSchema } from '../dbPool/schema/DanmakuSchema.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { checkUserTokenByUuidService, getUserUid } from './UserService.js'
import { buildBlockListMongooseFilter } from './BlockService.js'
import { checkVideoBlockedByKvidService } from './VideoService.js'
import { isPartPublic, publicVideoFilter } from './ReviewStateService.js'
import { logging } from './loggingService.js'

const checkDanmakuTarget = ({ videoId, partId }: GetDanmakuByKvidRequestDto): boolean => {
	return Number.isSafeInteger(videoId) && videoId > 0
		&& (partId === undefined || (typeof partId === 'string' && /^[a-f0-9]{24}$/.test(partId)))
}

const getPublicDanmakuPart = async ({ videoId, partId }: GetDanmakuByKvidRequestDto): Promise<{ partId: string; isFirstPart: boolean } | undefined> => {
	const { collectionName, schemaInstance } = VideoSchema
	// 读取实际保存的子文档 ID，避免 Mongoose 为缺少 ID 的旧子文档临时生成值。
	const videoResult = await selectDataByAggregateFromMongoDB(schemaInstance, collectionName, [
		{ $match: { videoId, ...publicVideoFilter } },
		{ $project: { 'videoPart._id': 1, 'videoPart.id': 1, 'videoPart.pendingReview': 1, 'videoPart.reviewStatus': 1 } },
	], { readPreference: 'primary' })
	const publicParts = videoResult.result?.[0]?.videoPart?.filter(isPartPublic) ?? []
	// 播放列表按 id 排序，兼容读取应和播放器选中的 P1 一致。
	const [firstPart] = publicParts.sort((left, right) => left.id - right.id)
	const targetPart = partId === undefined ? firstPart : publicParts.find(part => part._id?.toHexString() === partId)
	if (!targetPart?._id) {
		return undefined
	}
	return { partId: targetPart._id.toHexString(), isFirstPart: targetPart === firstPart }
}

/**
 * 用户向指定的公开视频分 P 发送弹幕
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

		const targetPart = await getPublicDanmakuPart(emitDanmakuRequest)
		if (!targetPart) {
			return { success: false, message: '弹幕发送失败，未找到对应的公开分 P' }
		}

		const { collectionName, schemaInstance } = DanmakuSchema
		type Danmaku = InferSchemaType<typeof schemaInstance>
		const nowDate = new Date().getTime()
		const emittedDanmaku = { ...emitDanmakuRequest, partId: targetPart.partId }
		const danmaku: Danmaku = {
			UUID: uuid,
			uid,
			...emittedDanmaku,
			editDateTime: nowDate,
		}
		try {
			const insertData2MongoDBResult = await insertData2MongoDB(danmaku, schemaInstance, collectionName)
			if (insertData2MongoDBResult && insertData2MongoDBResult.success) {
				return { success: true, message: '弹幕发送成功！', danmaku: emittedDanmaku }
			}
			return { success: false, message: '弹幕发送失败，存储弹幕数据失败' }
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
 * 根据 KVID 和分 P 获取弹幕列表，历史弹幕仅在首个公开分 P 返回
 * @param getDanmakuByKvidRequest 请求弹幕列表的查询参数
 * @param uid 当前用户的 UID
 * @param uuid 当前用户的 UUID
 * @param userDataBootstrapHint 用户数据初始化提示 Cookie
 * @returns 当前分 P 的弹幕列表
 */
export const getDanmakuListByKvidService = async (getDanmakuByKvidRequest: GetDanmakuByKvidRequestDto, uid?: number, uuid?: string, userDataBootstrapHint?: string): Promise<GetDanmakuByKvidResponseDto> => {
	try {
		if (!checkDanmakuTarget(getDanmakuByKvidRequest)) {
			logging('ERROR', '获取弹幕列表失败，数据校验失败', undefined, getDanmakuByKvidRequest)
			return { success: false, message: '获取弹幕列表失败，数据校验失败' }
		}

		const { videoId } = getDanmakuByKvidRequest
		const { collectionName, schemaInstance } = DanmakuSchema
		type Danmaku = InferSchemaType<typeof schemaInstance>

		try {
			const targetPart = await getPublicDanmakuPart(getDanmakuByKvidRequest)
			if (!targetPart) {
				return { success: false, message: '获取弹幕列表失败，未找到对应的公开分 P' }
			}

			const danmakuWhere: QueryType<Danmaku> = {
				videoId,
				// 历史弹幕缺少分 P 信息，只在首个公开分 P 兼容读取。
				partId: targetPart.isFirstPart ? { $in: [targetPart.partId, null] } : targetPart.partId,
			}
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

			const getDanmakuPipeline: PipelineStage[] = [
				{ $match: danmakuWhere },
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
	if (typeof emitDanmakuRequest.color !== 'string' || !hexColorRegex.test(emitDanmakuRequest.color)) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：颜色为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}
	if (typeof emitDanmakuRequest.enableRainbow !== 'boolean') {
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
	if (typeof emitDanmakuRequest.text !== 'string' || !emitDanmakuRequest.text || !Number.isFinite(emitDanmakuRequest.time) || !checkDanmakuTarget(emitDanmakuRequest)) {
		logging('ERROR', '发送弹幕出错，弹幕数据非法：必要的请求参数为空或格式错误', undefined, emitDanmakuRequest)
		return false
	}

	return true
}
