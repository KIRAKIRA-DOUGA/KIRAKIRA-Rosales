import { InferSchemaType, PipelineStage } from 'mongoose'
import { CreateOrUpdateBrowsingHistoryRequestDto, CreateOrUpdateBrowsingHistoryResponseDto, GetUserBrowsingHistoryWithFilterRequestDto, GetUserBrowsingHistoryWithFilterResponseDto } from '../controller/BrowsingHistoryControllerDto.js'
import { selectDataByAggregateFromMongoDB, findOneAndUpdateData4MongoDB } from '../dbPool/DbClusterPool.js'
import { QueryType } from '../dbPool/DbClusterPoolTypes.js'
import { BrowsingHistorySchema } from '../dbPool/schema/BrowsingHistorySchema.js'
import { checkUserTokenByUuidService, checkUserTokenService, getUserUid } from './UserService.js'
import { isPublicVideoId } from './PublicVideoService.js'
import { publicVideoFilter } from './ReviewStateService.js'
import { logging } from './loggingService.js'

/**
 * 更新或创建用户浏览历史
 * @param createBrowsingHistoryRequest 更新或创建用户浏览历史请求载荷
 * @param uid 用户 ID
 * @param token 用户安全令牌
 * @returns 更新或创建用户浏览历史响应结果
 */
export const createOrUpdateBrowsingHistoryService = async (createOrUpdateBrowsingHistoryRequest: CreateOrUpdateBrowsingHistoryRequestDto, cookieUuid: string, token: string): Promise<CreateOrUpdateBrowsingHistoryResponseDto> => {
	try {
		const { uuid, category, id, anchor } = createOrUpdateBrowsingHistoryRequest
		const nowDate = new Date().getTime()

		if (!checkCreateOrUpdateBrowsingHistoryRequest(createOrUpdateBrowsingHistoryRequest)) {
			logging('ERROR', '更新或创建用户浏览历史时出错，参数不合法')
			return { success: false, message: '更新或创建用户浏览历史时出错，参数不合法' }
		}

		if (uuid !== cookieUuid) {
			logging('ERROR', '更新或创建用户浏览历史时出错，更新历史记录的目标用户与当前登录用户不一致，不允许更新其他用户的历史记录！')
			return { success: false, message: '更新或创建用户浏览历史时出错，更新历史记录的目标用户与当前登录用户不一致，不允许更新其他用户的历史记录！' }
		}

		if (!(await checkUserTokenByUuidService(cookieUuid, token)).success) {
			logging('ERROR', '更新或创建用户浏览历史时出错，用户校验失败')
			return { success: false, message: '更新或创建用户浏览历史时出错，用户校验失败' }
		}
		if (category === 'video' && (!/^\d+$/.test(id) || !(await isPublicVideoId(Number(id))))) {
			return { success: false, message: '视频不可用' }
		}

		const uid = await getUserUid(uuid)
		if (uid === undefined || typeof uid !== 'number' || uid <= 0) {
			logging('ERROR', '更新或创建用户浏览历史时出错，UID 不存在', undefined, { uuid })
			return { success: false, message: '更新或创建用户浏览历史时出错，UID 不存在' }
		}

		const { collectionName, schemaInstance } = BrowsingHistorySchema
		type BrowsingHistoryType = InferSchemaType<typeof schemaInstance>

		// 搜索数据
		const BrowsingHistoryWhere: QueryType<BrowsingHistoryType> = {
			UUID: uuid,
			uid,
			category,
			id,
		}

		// 准备上传到 MongoDB 的数据
		const BrowsingHistoryData: BrowsingHistoryType = {
			UUID: uuid,
			uid,
			category,
			id,
			anchor,
			lastUpdateDateTime: nowDate,
			editDateTime: nowDate,
		}

		try {
			const insert2MongoDResult = await findOneAndUpdateData4MongoDB(BrowsingHistoryWhere, BrowsingHistoryData, schemaInstance, collectionName)
			const result = insert2MongoDResult.result
			if (insert2MongoDResult.success && result) {
				return { success: true, message: '更新或创建用户浏览历史成功', result: result as CreateOrUpdateBrowsingHistoryResponseDto['result'] }
			}
		} catch (_error) {
			logging('ERROR', '更新或创建用户浏览历史时出错，插入数据时出错')
			return { success: false, message: '更新或创建用户浏览历史时出错，插入数据时出错' }
		}
	} catch (error) {
		logging('ERROR', '更新或创建用户浏览历史时出错，未知原因：', error)
		return { success: false, message: '更新或创建用户浏览历史时出错，未知原因' }
	}
}

/**
 * 获取全部或过滤后的用户浏览历史，按对某一内容的最后访问时间降序排序
 * @param getUserBrowsingHistoryWithFilterRequest 获取用户浏览历史的请求载荷
 * @param uid 用户 ID
 * @param token 用户安全令牌
 * @returns 获取用户浏览历史的请求响应，全部或过滤后的用户浏览历史
 */
export const getUserBrowsingHistoryWithFilterService = async (getUserBrowsingHistoryWithFilterRequest: GetUserBrowsingHistoryWithFilterRequestDto, uid: number, token: string): Promise<GetUserBrowsingHistoryWithFilterResponseDto> => {
	try {
		if (checkGetUserBrowsingHistoryWithFilterRequest(getUserBrowsingHistoryWithFilterRequest)) {
			if ((await checkUserTokenService(uid, token)).success) {
				const { collectionName, schemaInstance } = BrowsingHistorySchema
				const title = getUserBrowsingHistoryWithFilterRequest.videoTitle?.trim()
				const titleFilter: PipelineStage[] = title ? [{
					$match: { 'video_info.title': { $regex: title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' } },
				}] : []

				// TODO: 下方这个 Aggregate 只适用于视频历史记录的搜索，不支持其他内容的历史记录
				const videoHistoryAggregateProps: PipelineStage[] = [
					{
						$match: {
							category: 'video',
							uid,
						},
					},
					{
						$addFields: {
							id_number: { $convert: { input: '$id', to: 'double', onError: null, onNull: null } },
						},
					},
					{
						$lookup: {
							from: 'videos',
							localField: 'id_number',
							foreignField: 'videoId',
							pipeline: [{ $match: publicVideoFilter }],
							as: 'video_info',
						},
					},
					{
						$unwind: { path: '$video_info', preserveNullAndEmptyArrays: true },
					},
					...titleFilter,
					{
						$lookup: {
							from: 'user-infos',
							localField: 'video_info.uploaderId', // 假设视频表中有 author_id 字段
							foreignField: 'uid',
							as: 'uploader_info',
						},
					},
					{
						$unwind: { path: '$uploader_info', preserveNullAndEmptyArrays: true },
					},
					{
						$sort: {
							lastUpdateDateTime: -1, // 按 lastUpdateDateTime 降序排序
						},
					},
					{
						$project: {
							_id: 0,
							category: 1,
							id: '$id_number',
							anchor: { $cond: [{ $ifNull: ['$video_info.videoId', false] }, '$anchor', '$$REMOVE'] },
							unavailable: { $cond: [{ $ifNull: ['$video_info.videoId', false] }, '$$REMOVE', true] },
							videoId: '$video_info.videoId',
							title: '$video_info.title',
							image: '$video_info.image',
							uploadDate: '$video_info.uploadDate',
							watchedCount: '$video_info.watchedCount',
							uploader: '$uploader_info.username',
							uploaderId: '$uploader_info.uid',
							duration: '$video_info.duration',
							description: '$video_info.description',
							lastUpdateDateTime: '$lastUpdateDateTime',
						},
					},
				]

				try {
					const result = await selectDataByAggregateFromMongoDB(schemaInstance, collectionName, videoHistoryAggregateProps, { readPreference: 'primary' })
					const browsingHistory = result.result as GetUserBrowsingHistoryWithFilterResponseDto['result']
					if (result.success && browsingHistory) {
						if (browsingHistory.length > 0) {
							return { success: true, message: '获取用户浏览历史成功', result: browsingHistory }
						} else {
							return { success: true, message: '用户的浏览历史为空', result: [] }
						}
					} else {
						logging('ERROR', '获取用户浏览历史时出错，未获取到数据')
						return { success: false, message: '获取用户浏览历史时出错，未获取到数据' }
					}
				} catch (_error) {
					logging('ERROR', '获取用户浏览历史时出错，获取用户浏览历史数据失败')
					return { success: false, message: '获取用户浏览历史时出错，获取用户浏览历史数据失败' }
				}
			} else {
				logging('ERROR', '获取用户浏览历史时出错，用户校验失败')
				return { success: false, message: '获取用户浏览历史时出错，用户校验失败' }
			}
		} else {
			logging('ERROR', '获取用户浏览历史时出错，请求参数不合法')
			return { success: false, message: '获取用户浏览历史时出错，请求参数不合法' }
		}
	} catch (error) {
		logging('ERROR', '获取用户浏览历史时出错，未知原因：', error)
		return { success: false, message: '获取用户浏览历史时出错，未知原因' }
	}
}

/**
 * 校验创建用户浏览历史的请求参数
 * @param createBrowsingHistoryRequest 创建用户浏览历史的请求参数
 * @returns 合法返回 true, 不合法返回 false
 */
const checkCreateOrUpdateBrowsingHistoryRequest = (createOrUpdateBrowsingHistoryRequest: CreateOrUpdateBrowsingHistoryRequestDto): boolean => {
	return (
		!!createOrUpdateBrowsingHistoryRequest.uuid
		&& (createOrUpdateBrowsingHistoryRequest.category === 'video' || createOrUpdateBrowsingHistoryRequest.category === 'photo' || createOrUpdateBrowsingHistoryRequest.category === 'comment')
		&& !!createOrUpdateBrowsingHistoryRequest.id
	)
}

/**
 * 校验获取用户浏览历史的请求载荷
 * @param getUserBrowsingHistoryWithFilterRequest 获取用户浏览历史的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkGetUserBrowsingHistoryWithFilterRequest = (getUserBrowsingHistoryWithFilterRequest: GetUserBrowsingHistoryWithFilterRequestDto): boolean => {
	if (getUserBrowsingHistoryWithFilterRequest.videoTitle && getUserBrowsingHistoryWithFilterRequest.videoTitle.length > 200) { // 视频标题过滤字段存在，且长度大于 200 视为不合法
		return false
	} else {
		return true
	}
}
