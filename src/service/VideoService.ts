import { Client } from '@elastic/elasticsearch'
import { InferSchemaType, PipelineStage } from 'mongoose'
import { createCloudflareImageUploadSignedUrl } from '../cloudflare/index.js'
import { isEmptyObject } from '../common/ObjectTool.js'
import { abortAndEndSession, commitAndEndSession, createAndStartSession } from '../common/MongoDBSessionTool.js'
import { generateSecureRandomString } from '../common/RandomTool.js'
import { CreateOrUpdateBrowsingHistoryRequestDto } from '../controller/BrowsingHistoryControllerDto.js'
import { ApprovePendingReviewVideoRequestDto, ApprovePendingReviewVideoResponseDto, CheckVideoBlockedByKvidResponseDto, CheckVideoExistRequestDto, CheckVideoExistResponseDto, DeleteVideoRequestDto, DeleteVideoResponseDto, GetVideoByKvidRequestDto, GetVideoByKvidResponseDto, GetVideoByUidRequestDto, GetVideoByUidResponseDto, GetVideoCoverUploadSignedUrlResponseDto, GetVideoFileTusEndpointRequestDto, PendingReviewVideoResponseDto, SearchVideoByKeywordRequestDto, SearchVideoByKeywordResponseDto, SearchVideoByVideoTagIdRequestDto, SearchVideoByVideoTagIdResponseDto, ThumbVideoResponseDto, UploadVideoRequestDto, UploadVideoResponseDto, VideoPartDto } from '../controller/VideoControllerDto.js'
import { countDataFromMongoDB, deleteOneDataFromMongoDB, findOneAndUpdateData4MongoDB, insertData2MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB, insertIfNotExist } from '../dbPool/DbClusterPool.js'
import { QueryType, SelectType, UpdateType } from '../dbPool/DbClusterPoolTypes.js'
import { VideoTagSchema } from '../dbPool/schema/VideoTagSchema.js'
import { RemovedVideoSchema, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { deleteDataFromElasticsearchCluster, insertData2ElasticsearchCluster, searchDataFromElasticsearchCluster } from '../elasticsearchPool/ElasticsearchClusterPool.js'
import { VideoDocument } from '../elasticsearchPool/template/VideoDocument.js'
import { createOrUpdateBrowsingHistoryService } from './BrowsingHistoryService.js'
import { getNextSequenceValueEjectService } from './SequenceValueService.js'
import { checkUserTokenByUuidService, getUserUid } from './UserService.js'
import { FollowingSchema } from '../dbPool/schema/FeedSchema.js'
import { buildBlockListMongooseFilter, checkBlockUserService, checkIsBlockedByOtherUserService } from './BlockService.js'
import { logging } from './loggingService.js'
import { VideoWatchRecordSchema } from '../dbPool/schema/VideoWatchRecordSchema.js'
import { VideoVoteSchema } from '../dbPool/schema/VideoVoteSchema.js'
import { getTodayBeginTimestampAndEndTimestamp } from '../common/DateTool.js'

// $lookup 的结果没有固定顺序。按投稿时的 ID 逐项取回标签，保留顺序和重复项。
const videoTagLookupStages: PipelineStage[] = [
	{ $lookup: {
		from: 'video-tags', localField: 'videoTagIds', foreignField: 'tagId', as: 'videoTagList',
		pipeline: [{ $project: { _id: 0, tagId: 1, tagNameList: 1 } }],
	} },
	{ $set: { videoTagList: { $reduce: {
		input: '$videoTagIds', initialValue: [],
		in: { $concatArrays: ['$$value', {
			$filter: { input: '$videoTagList', as: 'tag', cond: { $eq: ['$$tag.tagId', '$$this'] } },
		}] },
	} } } },
]

/**
 * 上传视频
 * @param uploadVideoRequest 待审核的视频资料
 * @param uuid 当前登录用户的 UUID
 * @param token 登录凭据
 * @returns 上传视频的结果
 */
export const updateVideoService = async (uploadVideoRequest: UploadVideoRequestDto, uuid: string, token: string): Promise<UploadVideoResponseDto> => {
	try {
		if (!checkUploadVideoRequest(uploadVideoRequest)) {
			return { success: false, message: '上传视频失败，请求参数不正确' }
		}
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			return { success: false, message: '上传视频失败，用户校验未通过' }
		}
		const uploaderId = await getUserUid(uuid)
		if (!uploaderId) {
			return { success: false, message: '上传视频失败，找不到上传者账号' }
		}

		const session = await createAndStartSession()
		if (!session) {
			return { success: false, message: '上传视频失败，无法启动事务' }
		}

		try {
			const videoTagIds = uploadVideoRequest.videoTagList.map(tag => tag.tagId)
			if (videoTagIds.length) {
				const tags = await countDataFromMongoDB({ tagId: { $in: videoTagIds } }, VideoTagSchema.schemaInstance, VideoTagSchema.collectionName, { session })
				if (!tags.success || tags.result !== new Set(videoTagIds).size) {
					await abortAndEndSession(session)
					return { success: false, message: '上传视频失败，所选标签不存在' }
				}
			}

			const __VIDEO_SEQUENCE_EJECT__ = [9, 42, 233, 404, 2233, 10388, 10492, 114514] // 生成 KVID 时要跳过的数字
			const sequence = await getNextSequenceValueEjectService('video', __VIDEO_SEQUENCE_EJECT__, 1, 1, session)
			const videoId = sequence.sequenceValue
			if (!sequence.success || videoId === null || videoId === undefined) {
				await abortAndEndSession(session)
				return { success: false, message: '上传视频失败，获取视频 ID 失败' }
			}

			// 准备上传到 MongoDB 的数据
			const nowDate = Date.now()
			const { collectionName, schemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof schemaInstance>
			const videoPart = uploadVideoRequest.videoPart.map(part => ({ ...part, editDateTime: nowDate }))
			const video: Video = {
				videoId,
				videoPart: videoPart as Video['videoPart'], // TODO: Mongoose issue: #12420
				title: uploadVideoRequest.title,
				image: uploadVideoRequest.image,
				uploadDate: nowDate,
				watchedCount: 0,
				uploaderUUID: uuid,
				uploaderId,
				duration: uploadVideoRequest.duration,
				description: uploadVideoRequest.description,
				videoCategory: uploadVideoRequest.videoCategory,
				copyright: uploadVideoRequest.copyright,
				originalAuthor: uploadVideoRequest.originalAuthor,
				originalLink: uploadVideoRequest.originalLink,
				pushToFeed: uploadVideoRequest.pushToFeed,
				ensureOriginal: uploadVideoRequest.ensureOriginal,
				videoTagIds,
				pendingReview: true,
				editDateTime: nowDate,
			}

			// 待审核视频只保存到数据库，审核通过后才写入搜索索引。
			const inserted = await insertData2MongoDB(video, schemaInstance, collectionName, { session })
			if (!inserted.success) {
				await abortAndEndSession(session)
				return { success: false, message: '上传视频失败，无法保存视频信息' }
			}
			await commitAndEndSession(session)
			return { success: true, videoId, message: '视频上传成功' }
		} catch (error) {
			await abortAndEndSession(session).catch(abortError => logging('ERROR', '上传视频后回滚事务失败', abortError))
			throw error
		}
	} catch (error) {
		logging('ERROR', '上传视频失败', error)
		return { success: false, message: '视频上传失败' }
	}
}

/**
 * 获取主页视频 // TODO 应该使用推荐算法，而不是获取最后上传的 100 个视频
 * @param uuid 当前用户的 UUID，游客可省略
 * @param token 登录凭据
 * @param userDataBootstrapHint 服务端渲染时读取展示偏好的标识
 * @returns 获取主页视频的请求响应
 */
export const getThumbVideoService = async (uuid?: string, token?: string, userDataBootstrapHint?: string): Promise<ThumbVideoResponseDto> => {
	try {
		const blockListFilter = await buildBlockListMongooseFilter(
			[
				{
					attr: 'uploaderUUID',
					category: 'block-uuid',
				},
				{
					attr: 'uploaderUUID',
					category: 'hide-uuid',
				},
				{
					attr: 'videoTagIds',
					category: 'tag-id',
				},
				{
					attr: 'title',
					category: 'keyword',
				},
				{
					attr: 'title',
					category: 'regex',
				},
			],
			uuid && token ? { uuid, token } : { userDataBootstrapHint },
		)

		const getThumbVideoPipeline: PipelineStage[] = [
			{ $match: { pendingReview: false } },
			{
				$lookup: {
					from: 'user-infos',
					localField: 'uploaderUUID',
					foreignField: 'UUID',
					as: 'uploader_info',
				},
			},
			...blockListFilter.filter,
			{ $skip: 0 }, // 跳过指定数量的文档 // TODO: 目前的值是占位符
			{ $limit: 100 }, // 限制返回的文档数量 // TODO: 目前的值是占位符
			{
				$unwind: '$uploader_info',
			},
			{
				$sort: {
					uploadDate: -1, // 按 uploadDate 降序排序
				},
			},
			{
				$project: {
					videoId: 1,
					title: 1,
					image: 1,
					uploadDate: 1,
					watchedCount: 1,
					uploaderId: 1, // 上传者 UID
					duration: 1,
					description: 1,
					editDateTime: 1,
					uploader: '$uploader_info.username', // 上传者的名字
					uploaderNickname: '$uploader_info.userNickname', // 上传者的昵称
					...blockListFilter.additionalFields, // 黑名单过滤器的额外字段
				},
			},
		]

		try {
			const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
			type ThumbVideo = InferSchemaType<typeof videoSchemaInstance>

			const result = await selectDataByAggregateFromMongoDB<ThumbVideo>(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline)
			const videoResult = result.result

			if (!result.success || !videoResult) {
				logging('ERROR', '获取到的视频数组长度小于等于 0')
				return { success: false, message: '获取首页视频时出现异常，视频数量为 0', videosCount: 0, videos: [] }
			}

			const videosCount = videoResult.length
			return { success: true, message: '获取首页视频成功', videosCount, videos: videoResult }
		} catch (error) {
			logging('ERROR', '获取首页视频时出现异常，查询失败：', error)
			return { success: false, message: '获取首页视频时出现异常', videosCount: 0, videos: [] }
		}
	} catch (error) {
		logging('ERROR', '获取首页视频失败：', error)
		return { success: false, message: '获取首页视频失败', videosCount: 0, videos: [] }
	}
}

/**
 * 根据视频 ID (KVID) 检查视频是否存在
 * @param checkVideoExistRequestDto 根据视频 ID (KVID) 检查视频是否存在的请求载荷
 * @returns 视频是否存在
 */
export const checkVideoExistByKvidService = async (checkVideoExistRequestDto: CheckVideoExistRequestDto): Promise<CheckVideoExistResponseDto> => {
	try {
		if (checkGetVideoByKvidRequest(checkVideoExistRequestDto)) {
			const { collectionName, schemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof schemaInstance>
			const where: QueryType<Video> = {
				videoId: checkVideoExistRequestDto.videoId,
				pendingReview: false,
			}
			const select: SelectType<Video> = {
				videoId: 1,
			}
			try {
				const result = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName)
				const videoResult = result.result
				if (result.success && videoResult) {
					const videosCount = videoResult?.length
					if (videosCount === 1) {
						return { success: true, message: '视频存在', exist: true }
					} else {
						logging('ERROR', '获取到的视频数组长度不等于 1')
						return { success: false, message: '获取视频信息错误，视频不存在', exist: false }
					}
				} else {
					logging('ERROR', '获取到的视频结果或视频数组为空')
					return { success: false, message: '获取视频信息错误，视频不存在', exist: false }
				}
			} catch (error) {
				logging('ERROR', '获取视频失败：', error)
				return { success: false, message: '获取视频信息错误，视频不存在', exist: false }
			}
		} else {
			logging('ERROR', 'KVID 为空')
			return { success: false, message: '获取视频信息错误，KVID 为空', exist: false }
		}
	} catch (error) {
		logging('ERROR', '获取视频失败：', error)
		return { success: false, message: '获取视频信息错误，未知错误', exist: false }
	}
}

/**
 * 根据 kvid 判断用户是否被屏蔽
 * @param videoId 视频的 KVID
 * @param selectorUuid 用户的 UUID
 * @param selectorToken 用户的 Token
 * @returns 查询结果及双方的屏蔽、隐藏状态
 */
export const checkVideoBlockedByKvidService = async (videoId: number, selectorUuid: string, selectorToken: string): Promise<CheckVideoBlockedByKvidResponseDto> => {
	try {
		const isBlocked = false
		let isBlockedByOther = false
		let isHidden = false

		const { collectionName, schemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof schemaInstance>
		const where: QueryType<Video> = {
			videoId,
		}
		const select: SelectType<Video> = {
			uploaderUUID: 1,
		}
		const videoResult = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName)
		if (!videoResult.success || !videoResult.result || videoResult.result.length === 0) {
			logging('ERROR', '检查视频是否被屏蔽失败，未找到对应的视频')
			return { success: false, message: '检查视频是否被屏蔽失败，未找到对应的视频' }
		}
		const video = videoResult.result?.[0]
		const uploaderUUID = video.uploaderUUID
		if (!uploaderUUID) {
			logging('ERROR', '检查视频是否被屏蔽失败，视频上传者 UID 为空')
			return { success: false, message: '检查视频是否被屏蔽失败，视频上传者 UID 为空' }
		}
		const targetUid = await getUserUid(uploaderUUID)
		if (!targetUid) {
			logging('ERROR', '检查视频是否被屏蔽失败，视频上传者 UID 不存在')
			return { success: false, message: '检查视频是否被屏蔽失败，视频上传者 UID 不存在' }
		}

		const checkBlockUserResult = await checkBlockUserService({ uid: targetUid }, selectorUuid, selectorToken)
		const checkIsBlockedByOtherUserResult = await checkIsBlockedByOtherUserService({ targetUid }, selectorUuid, selectorToken)
		if (!checkBlockUserResult.success && !checkIsBlockedByOtherUserResult.success) {
			logging('ERROR', '检查视频是否被屏蔽失败，无法检查用户是否被屏蔽')
			return { success: false, message: '检查视频是否被屏蔽失败，无法检查用户是否被屏蔽' }
		}

		// 1. 检查上传者是否已经被当前用户隐藏
		if (checkBlockUserResult.isHidden) {
			isHidden = true
		}

		// 2. 检查当前用户是否已经被上传者屏蔽
		if (checkIsBlockedByOtherUserResult.isBlocked) {
			isBlockedByOther = true
		}

		// 3. 检查当前用户是否与上传者双向屏蔽
		if (checkBlockUserResult.isBlocked && checkIsBlockedByOtherUserResult.isBlocked) {
			return { success: true, message: '你与该用户已双向屏蔽', isBlockedByOther, isBlocked: true, isHidden }
		}

		// 4. 检查上传者是否已经被当前用户屏蔽
		if (checkBlockUserResult.isBlocked) {
			return { success: true, message: '你已屏蔽该用户', isBlockedByOther, isBlocked: true, isHidden }
		}
		return { success: true, message: '未屏蔽', isBlocked, isBlockedByOther, isHidden }
	} catch (error) {
		logging('ERROR', '检查视频是否被屏蔽失败：', error)
		return { success: false, message: '检查视频是否被屏蔽失败，未知错误' }
	}
}

/**
 * 根据 kvid 获取视频详细信息（用户打开某个视频页面）
 * @param getVideoByKvidRequest 包含视频 KVID 的查询参数
 * @param selectorUuid 当前观看者的 UUID，游客可省略
 * @param selectorToken 当前观看者的登录凭据
 * @returns 视频数据
 */
export const getVideoByKvidService = async (getVideoByKvidRequest: GetVideoByKvidRequestDto, selectorUuid?: string, selectorToken?: string): Promise<GetVideoByKvidResponseDto> => {
	try {
		const { videoId } = getVideoByKvidRequest
		const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema

		let isHidden = false
		let isBlockedByOther = false

		// 判断请求参数是否合法
		if (!checkGetVideoByKvidRequest(getVideoByKvidRequest)) {
			logging('ERROR', '视频页 - KVID 为空')
			return { success: false, message: '视频页 - 必要的请求参数为空', isBlocked: false, isBlockedByOther, isHidden }
		}

		// 构建视频查询 Pipeline
		const getThumbVideoPipeline: PipelineStage[] = [
			{
				$match: {
					videoId, // 通过 videoId 过滤视频
					pendingReview: false,
				},
			},
			{
				$limit: 1, // 如果意外获取多条视频，只获取第一条
			},
			{
				$lookup: { // 关联用户信息表，获取上传者信息
					from: 'user-infos',
					localField: 'uploaderUUID',
					foreignField: 'UUID',
					as: 'uploader_info',
				},
			},
			{
				$unwind: '$uploader_info', // 平铺上传者信息
			},
			...videoTagLookupStages,
			{
				$project: {
					videoId: 1,
					videoPart: 1,
					title: 1,
					image: 1,
					uploadDate: 1,
					watchedCount: 1,
					uploaderUUID: 1,
					uploaderId: 1,
					duration: 1,
					description: 1,
					editDateTime: 1,
					videoCategory: 1,
					copyright: 1,
					videoTagList: 1,
					ensureOriginal: 1,
					pushToFeed: 1,
					uploaderInfo: {
						uid: '$uploader_info.uid',
						username: '$uploader_info.username',
						userNickname: '$uploader_info.userNickname',
						avatar: '$uploader_info.avatar',
						userBannerImage: '$uploader_info.userBannerImage',
						signature: '$uploader_info.signature',
					},
				},
			},
		]

		try {
			// 使用 Pipeline 查询视频及上传者数据
			const result = await selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline)
			const row = result.result?.[0] as GetVideoByKvidResponseDto['video'] & { uploaderUUID: string }
			if (!result.success || !row) {
				logging('ERROR', '视频页 - 获取到的视频结果或视频数组为空')
				return { success: false, message: '视频页 - 未获取到视频', isBlocked: false, isBlockedByOther, isHidden }
			}

			const { uploaderUUID, ...video } = row
			video.uploaderInfo.isFollowing = false // 默认没有关注上传者
			video.uploaderInfo.isSelf = false // 默认上传者不是自己

			if ((await checkUserTokenByUuidService(selectorUuid, selectorToken)).success) { // 如果用户已登录
				const checkBlockUserResult = await checkBlockUserService({ uid: video.uploaderInfo.uid }, selectorUuid, selectorToken)
				const checkIsBlockedByOtherUserResult = await checkIsBlockedByOtherUserService({ targetUid: video.uploaderInfo.uid }, selectorUuid, selectorToken)

				// 1. 检查上传者是否已经被当前用户隐藏
				if (checkBlockUserResult.isHidden) {
					isHidden = true
				}

				// 2. 检查当前用户是否已经被上传者屏蔽
				if (checkIsBlockedByOtherUserResult.isBlocked) {
					isBlockedByOther = true
				}

				// 3. 检查当前用户是否与上传者双向屏蔽
				if (checkBlockUserResult.isBlocked && checkIsBlockedByOtherUserResult.isBlocked) {
					return { success: true, message: '视频页 - 未获取到视频，你与该用户已双向屏蔽', isBlockedByOther, isBlocked: true, isHidden }
				}

				// 4. 检查上传者是否已经被当前用户屏蔽
				if (checkBlockUserResult.isBlocked) {
					return { success: true, message: '视频页 - 未获取到视频，你已屏蔽该用户', isBlockedByOther, isBlocked: true, isHidden }
				}

				// 5. 记录视频播放量（一人一天看一个视频不管看多少次都只加一次播放量）
				const watchedCount = await recordVideoWatchAndIncrementCount(videoId, selectorUuid)
				if (watchedCount !== undefined) {
					// 使用数据库递增后的播放量，包含其他用户已经计入的观看。
					video.watchedCount = watchedCount
				}

				// 6. 存储浏览历史记录
				const createOrUpdateBrowsingHistoryRequest: CreateOrUpdateBrowsingHistoryRequestDto = {
					category: 'video',
					id: String(video.videoId),
				}
				await createOrUpdateBrowsingHistoryService(createOrUpdateBrowsingHistoryRequest, selectorUuid, selectorToken)

				// 7. 查询上传者是否被当前登录用户关注
				const { collectionName: followingSchemaCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema
				type Following = InferSchemaType<typeof followingSchemaInstance>
				const followingWhere: QueryType<Following> = {
					followerUuid: selectorUuid,
					followingUuid: uploaderUUID,
				}
				const followingSelect: SelectType<Following> = {
					followerUuid: 1,
					followingUuid: 1,
					followingType: 1,
				}
				const selectFollowingDataResult = await selectDataFromMongoDB<Following>(followingWhere, followingSelect, followingSchemaInstance, followingSchemaCollectionName)
				const followingResult = selectFollowingDataResult?.result
				if (selectFollowingDataResult.success && followingResult.length === 1) { // 如果能查询到结果，则代表正在关注
					video.uploaderInfo.isFollowing = true
				}

				// 8. 如果上传者 uuid 和当前登录用户 uuid 相同，则是自己查看自己的视频
				if (uploaderUUID === selectorUuid) {
					video.uploaderInfo.isSelf = true
				}

				// 9. 查询视频点赞/点踩信息
				try {
					const votes = VideoVoteSchema
					type Totals = { upvotes: number; downvotes: number }
					type VideoVote = InferSchemaType<typeof votes.schemaInstance>
					const personalVoteWhere: QueryType<VideoVote> = { videoId, UUID: selectorUuid }
					const voteDirectionSelect: SelectType<VideoVote> = { direction: 1 }
					const [totals, personal] = await Promise.all([
						selectDataByAggregateFromMongoDB<Totals>(votes.schemaInstance, votes.collectionName, [
							{ $match: { videoId } },
							{ $group: {
								_id: null,
								upvotes: { $sum: { $cond: [{ $eq: ['$direction', 'upvote'] }, 1, 0] } },
								downvotes: { $sum: { $cond: [{ $eq: ['$direction', 'downvote'] }, 1, 0] } },
							} },
						]),
						selectDataFromMongoDB<VideoVote>(personalVoteWhere, voteDirectionSelect, votes.schemaInstance, votes.collectionName),
					])
					const direction = personal.result?.[0]?.direction
					video.userHasUpvoted = direction === 'upvote'
					video.userHasDownvoted = direction === 'downvote'
					video.videoUpvoteCount = totals.result?.[0]?.upvotes ?? 0
					video.videoDownvoteCount = totals.result?.[0]?.downvotes ?? 0
				} catch (error) {
					// 赞踩是详情中的可选信息，查询失败时仍返回已查到的视频。
					logging('ERROR', '获取视频赞踩信息失败', error, { videoId })
				}
			}

			return {
				success: true,
				message: '视频页 - 获取视频成功',
				video,
				isBlocked: false,
				isBlockedByOther,
				isHidden,
			}
		} catch (error) {
			logging('ERROR', '视频页 - 视频查询失败：', error)
			return { success: false, message: '视频页 - 视频查询失败', isBlocked: false, isBlockedByOther, isHidden }
		}
	} catch (error) {
		logging('ERROR', '获取视频失败：', error)
		return { success: false, message: '获取视频失败：', isBlocked: false, isBlockedByOther: false, isHidden: false }
	}
}

/**
 * 根据 UID 获取该用户上传的视频
 * @param getVideoByUidRequest 根据 UID 获取该用户上传的视频的请求 UID
 * @param selectorUuid 当前查看者的 UUID，游客可省略
 * @param selectorToken 当前查看者的登录凭据，游客可省略
 * @returns 请求到的视频信息
 */
export const getVideoByUidRequestService = async (getVideoByUidRequest: GetVideoByUidRequestDto, selectorUuid?: string, selectorToken?: string): Promise<GetVideoByUidResponseDto> => {
	try {
		let isHidden = false
		let isBlockedByOther = false

		if (!checkGetVideoByUidRequest(getVideoByUidRequest)) {
			logging('ERROR', '根据 UID 获取视频失败，请求的 UID 为空：')
			return { success: false, message: '根据 UID 获取视频失败，请求的 UID 为空', videosCount: 0, videos: [], isBlockedByOther, isBlocked: false, isHidden }
		}

		const { uid } = getVideoByUidRequest

		if (selectorUuid && selectorToken && (await checkUserTokenByUuidService(selectorUuid, selectorToken)).success) {
			const checkBlockUserResult = await checkBlockUserService({ uid }, selectorUuid, selectorToken)
			const checkIsBlockedByOtherUserResult = await checkIsBlockedByOtherUserService({ targetUid: uid }, selectorUuid, selectorToken)

			// 1. 检查上传者是否已经被当前用户隐藏
			if (checkBlockUserResult.isHidden) {
				isHidden = true
			}

			// 2. 检查当前用户是否已经被上传者屏蔽
			if (checkIsBlockedByOtherUserResult.isBlocked) {
				isBlockedByOther = true
			}

			// 3. 检查当前用户是否与上传者双向屏蔽
			if (checkBlockUserResult.isBlocked && checkIsBlockedByOtherUserResult.isBlocked) {
				return { success: true, message: '根据 UID 获取视频失败，你与该用户已双向屏蔽', videosCount: 0, videos: [], isBlockedByOther, isBlocked: true, isHidden }
			}

			// 4. 检查上传者是否已经被当前用户屏蔽
			if (checkBlockUserResult.isBlocked) {
				return { success: true, message: '根据 UID 获取视频失败，你已屏蔽该用户', videosCount: 0, videos: [], isBlockedByOther, isBlocked: true, isHidden }
			}
		}

		const { collectionName, schemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof schemaInstance>
		const where: QueryType<Video> = {
			uploaderId: uid,
			pendingReview: false,
		}
		const select: SelectType<Video> = {
			videoId: 1,
			videoPart: 1,
			title: 1,
			image: 1,
			uploadDate: 1,
			watchedCount: 1,
			uploaderId: 1,
			duration: 1,
			description: 1,
			editDateTime: 1,
		}

		try {
			const result = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName)
			const videoResult = result.result
			if (!result.success || !videoResult) {
				logging('ERROR', '根据 UID 获取视频失败，获取的结果失败或为空')
				return { success: false, message: '根据 UID 获取视频失败，获取的结果失败或为空', videosCount: 0, videos: [], isBlockedByOther, isBlocked: false, isHidden }
			}

			const videoResultLength = videoResult?.length

			if (videoResultLength <= 0) {
				return { success: true, message: '该用户似乎未上传过视频', videosCount: 0, videos: [], isBlockedByOther, isBlocked: false, isHidden }
			}

			return { success: true, message: '根据 UID 获取视频成功', videosCount: videoResultLength, videos: videoResult, isBlockedByOther, isBlocked: false, isHidden }
		} catch (error) {
			logging('ERROR', '根据 UID 获取视频失败，检索视频出错：', error)
			return { success: false, message: '根据 UID 获取视频失败，检索视频出错', videosCount: 0, videos: [], isBlockedByOther, isBlocked: false, isHidden }
		}
	} catch (error) {
		logging('ERROR', '根据 UID 获取视频失败，未知原因：', error)
		return { success: false, message: '根据 UID 获取视频失败，未知原因', videosCount: 0, videos: [], isBlockedByOther: false, isBlocked: false, isHidden: false }
	}
}

/**
 * 根据关键字搜索已公开的视频，按 Elasticsearch 相关度返回结果
 * @param searchVideoByKeywordRequest 请求参数，搜索的关键字
 * @param client Elasticsearch 连接客户端
 * @returns 搜索视频的请求结果
 */
export const searchVideoByKeywordService = async (searchVideoByKeywordRequest: SearchVideoByKeywordRequestDto, client: Client | undefined): Promise<SearchVideoByKeywordResponseDto> => {
	const empty = { videosCount: 0, videos: [] }
	try {
		if (!checkSearchVideoByKeywordRequest(searchVideoByKeywordRequest) || !client || isEmptyObject(client)) {
			return { success: false, message: '搜索视频失败，必要参数为空', ...empty }
		}
		const { indexName, schema } = VideoDocument
		const query = { query_string: {
			query: searchVideoByKeywordRequest.keyword,
			fields: Object.keys(schema),
			lenient: true, // 同时搜索数值型 KVID 和文本字段，文字关键词仍可匹配标题等字段。
		} }
		const hits = await searchDataFromElasticsearchCluster(client, indexName, schema, query)
		if (!hits.success) {
			return { success: false, message: '搜索索引查询失败', ...empty }
		}
		const videoIds = [...new Set((hits.result ?? []).map(hit => hit.kvid))]
		if (!videoIds.length) {
			return { success: true, message: '搜索成功，结果为空', ...empty }
		}

		// MongoDB 的 $in 不保留传入顺序，按搜索结果中的位置恢复相关度排序。
		type SearchVideo = SearchVideoByKeywordResponseDto['videos'][number]
		const rows = await selectDataByAggregateFromMongoDB<SearchVideo>(VideoSchema.schemaInstance, VideoSchema.collectionName, [
			{ $match: { pendingReview: false, videoId: { $in: videoIds } } },
			{ $set: { searchOrder: { $indexOfArray: [videoIds, '$videoId'] } } },
			{ $sort: { searchOrder: 1 } },
			{ $lookup: { from: 'user-infos', localField: 'uploaderUUID', foreignField: 'UUID', as: 'author' } },
			{ $unwind: '$author' },
			{ $limit: 10 }, // 与 Elasticsearch 默认返回条数一致
			{ $project: {
				_id: 0, videoId: 1, title: 1, image: 1, uploadDate: 1, watchedCount: 1,
				uploader: '$author.username', uploaderId: 1, duration: 1, description: 1,
			} },
		])
		if (!rows.success || !rows.result) {
			return { success: false, message: '读取搜索结果中的视频失败', ...empty }
		}
		const videos = rows.result
		return { success: true, message: '搜索视频成功', videosCount: videos.length, videos }
	} catch (error) {
		logging('ERROR', '搜索视频失败', error)
		return { success: false, message: '搜索视频失败，请稍后再试', ...empty }
	}
}

/**
 * 获取视频文件 TUS 上传端点
 * @param uuid 当前用户 UUID
 * @param token 用户 token
 * @param getVideoFileTusEndpointRequest 获取视频文件 TUS 上传端点的请求载荷
 * @returns 获取视频文件 TUS 上传端点地址
 */
export const getVideoFileTusEndpointService = async (uuid: string, token: string, getVideoFileTusEndpointRequest: GetVideoFileTusEndpointRequestDto): Promise<string | undefined> => {
	try {
		if ((await checkUserTokenByUuidService(uuid, token)).success) {
			const streamTusEndpointUrl = process.env.CF_STREAM_TUS_ENDPOINT_URL
			const streamToken = process.env.CF_STREAM_TOKEN

			const uploadLength = getVideoFileTusEndpointRequest.uploadLength
			const uploadMetadata = getVideoFileTusEndpointRequest.uploadMetadata

			if (!streamTusEndpointUrl && !streamToken) {
				logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, streamTusEndpointUrl 和 streamToken 可能为空。请检查环境变量设置（CF_STREAM_TUS_ENDPOINT_URL, CF_STREAM_TOKEN）')
				return undefined
			}

			try {
				const videoTusEndpointResponse = await fetch(streamTusEndpointUrl, {
					method: 'POST',
					headers: {
						Authorization: `Bearer ${streamToken}`,
						'Tus-Resumable': '1.0.0',
						'Upload-Length': `${uploadLength}`,
						'Upload-Metadata': uploadMetadata,
					},
				})

				if (!videoTusEndpointResponse.ok) {
					logging('ERROR', `无法创建 Cloudflare Stream TUS Endpoint, HTTP error! status: ${videoTusEndpointResponse.status}`)
					return undefined
				}

				const videoTusEndpoint = videoTusEndpointResponse.headers.get('location')

				if (videoTusEndpoint) {
					return videoTusEndpoint
				} else {
					logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, 请求结果为空')
					return undefined
				}
			} catch (error) {
				logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, 发送请求失败', error, { responseData: error?.response?.data })
				return undefined
			}
		} else {
			logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, 用户校验未通过')
			return undefined
		}
	} catch (error) {
		logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, 未知错误：', error)
		return undefined
	}
}

/**
 * 获取用于上传视频封面图的预签名 URL
 * @param uuid 当前用户 UUID
 * @param token 用户 token
 * @returns GetVideoCoverUploadSignedUrlResponseDto 获取用于上传视频封面图的预签名 URL 响应结果
 */
export const getVideoCoverUploadSignedUrlService = async (uuid: string, token: string): Promise<GetVideoCoverUploadSignedUrlResponseDto> => {
	try {
		if ((await checkUserTokenByUuidService(uuid, token)).success) {
			const now = new Date().getTime()
			const fileName = `video-cover-${generateSecureRandomString(32)}-${now}`
			try {
				const signedUrl = await createCloudflareImageUploadSignedUrl(fileName, 660)
				if (signedUrl) {
					return { success: true, message: '获取视频封面图上传预签名 URL 成功', result: { fileName, signedUrl } }
				}
			} catch (error) {
				logging('ERROR', '获取视频封面图上传预签名 URL 失败，请求失败', error)
				return { success: false, message: '获取视频封面图上传预签名 URL 失败，请求失败' }
			}
		} else {
			logging('ERROR', '获取视频封面图上传预签名 URL 失败，用户校验未通过')
			return { success: false, message: '获取视频封面图上传预签名 URL 失败，用户校验未通过' }
		}
	} catch (error) {
		logging('ERROR', '获取视频封面图上传预签名 URL 失败：', error)
		return { success: false, message: '获取视频封面图上传预签名 URL 失败，未知原因' }
	}
}

/**
 * 根据视频 TAG ID 搜索视频数据
 * @param searchVideoByVideoTagIdRequest 根据视频 TAG ID 搜索视频的请求载荷
 * @returns 通过视频 TAG ID 获取视频的请求响应
 */
export const searchVideoByVideoTagIdService = async (searchVideoByVideoTagIdRequest: SearchVideoByVideoTagIdRequestDto): Promise<SearchVideoByVideoTagIdResponseDto> => {
	const empty = { videosCount: 0, videos: [] }
	try {
		if (!checkSearchVideoByVideoTagIdRequest(searchVideoByVideoTagIdRequest)) {
			return { success: false, message: '无法通过 TAG ID 获取视频，请求参数不合法', ...empty }
		}
		type Video = SearchVideoByVideoTagIdResponseDto['videos'][number]
		const rows = await selectDataByAggregateFromMongoDB<Video>(VideoSchema.schemaInstance, VideoSchema.collectionName, [
			{ $match: { pendingReview: false, videoTagIds: { $all: searchVideoByVideoTagIdRequest.tagId } } },
			...videoTagLookupStages,
			{ $lookup: {
				from: 'user-infos', localField: 'uploaderId', foreignField: 'uid', as: 'uploaderInfo',
				pipeline: [{ $project: { _id: 0, uid: 1, username: 1, userNickname: 1, avatar: 1, userBannerImage: 1, signature: 1 } }],
			} },
			{ $unwind: { path: '$uploaderInfo', preserveNullAndEmptyArrays: true } },
			{ $project: {
				videoId: 1, videoPart: 1, title: 1, image: 1, uploadDate: 1, watchedCount: 1, uploaderId: 1,
				duration: 1, description: 1, editDateTime: 1, videoCategory: 1, copyright: 1, videoTagList: 1,
				uploaderInfo: 1, uploader: '$uploaderInfo.username',
			} },
		])
		if (!rows.success || !rows.result) {
			return { success: false, message: '通过 TAG ID 搜索时出错，搜索结果为空', ...empty }
		}
		const videos = rows.result
		return { success: true, message: videos.length ? '通过 TAG ID 搜索视频成功' : '通过 TAG ID 搜索未找到视频', videosCount: videos.length, videos }
	} catch (error) {
		logging('ERROR', '通过 TAG ID 搜索视频失败', error)
		return { success: false, message: '通过 TAG ID 搜索视频失败', ...empty }
	}
}

/**
 * 归档并删除当前投稿者自己的视频，包括待审核稿件。
 * @param deleteVideoRequest 删除一个视频的请求载荷
 * @param uuid 投稿者的 UUID，取自登录 Cookie
 * @param token 投稿者的登录凭据
 * @param esClient Elasticsearch 客户端连接
 * @returns 删除一个视频的请求响应
 */
export const deleteSelfVideoService = async (deleteVideoRequest: DeleteVideoRequestDto, uuid: string, token: string, esClient: Client): Promise<DeleteVideoResponseDto> => {
	try {
		if (!checkDeleteVideoRequest(deleteVideoRequest) || !esClient || isEmptyObject(esClient)) {
			return { success: false, message: '删除自己的视频失败，参数不合法' }
		}
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			return { success: false, message: '删除自己的视频失败，登录校验未通过' }
		}
		const operatorUid = await getUserUid(uuid)
		if (operatorUid === undefined) {
			return { success: false, message: '删除自己的视频失败，未找到投稿者的 UID' }
		}

		const session = await createAndStartSession()
		if (!session) {
			return { success: false, message: '删除自己的视频失败，无法启动事务' }
		}

		try {
			const videoId = deleteVideoRequest.videoId
			type Video = InferSchemaType<typeof VideoSchema.schemaInstance>
			const where: QueryType<Video> = { videoId, uploaderUUID: uuid }
			const archiveVideoSelect: SelectType<Video> = { _id: 0 }
			const selected = await selectDataFromMongoDB<Video>(where, archiveVideoSelect, VideoSchema.schemaInstance, VideoSchema.collectionName, { session })
			const original = selected.result?.[0]
			if (!selected.success || !original) {
				await abortAndEndSession(session)
				return { success: false, message: '删除自己的视频失败，未找到你的这条投稿' }
			}
			// 归档读取原始记录，保留详情接口未返回的字段及分 P 数据。
			const archive = { ...original, _operatorUUID_: uuid, _operatorUid_: operatorUid, editDateTime: Date.now() }
			const saved = await insertData2MongoDB(archive, RemovedVideoSchema.schemaInstance, RemovedVideoSchema.collectionName, { session })
			if (!saved.success) {
				await abortAndEndSession(session)
				return { success: false, message: '删除自己的视频失败，无法保存视频归档' }
			}
			const deleted = await deleteOneDataFromMongoDB(where, VideoSchema.schemaInstance, VideoSchema.collectionName, { session })
			if (!deleted.success || deleted.result?.deletedCount !== 1) {
				await abortAndEndSession(session)
				return { success: false, message: '删除自己的视频失败，未能删除视频记录' }
			}
			// 首次投稿可能还没有搜索索引。已有索引时，待审核稿件也可能留有上次审核写入的文档。
			if (!original.pendingReview || await esClient.indices.exists({ index: VideoDocument.indexName })) {
				const removedFromIndex = await deleteDataFromElasticsearchCluster(esClient, VideoDocument.indexName, { kvid: videoId })
				if (!removedFromIndex) {
					await abortAndEndSession(session)
					return { success: false, message: '删除自己的视频失败，无法清理视频的搜索记录' }
				}
			}
			await commitAndEndSession(session)
			return { success: true, message: '删除视频成功' }
		} catch (error) {
			await abortAndEndSession(session).catch(abortError => logging('ERROR', '删除自己的视频时回滚事务失败', abortError))
			throw error
		}
	} catch (error) {
		logging('ERROR', '删除自己的视频失败', error)
		return { success: false, message: '删除自己的视频失败' }
	}
}


/**
 * 管理员归档并删除指定的已公开视频。
 * @param deleteVideoRequest 包含视频 ID 的删除请求
 * @param adminUuid 已通过删除接口权限检查的管理员 UUID
 * @param adminToken 管理员的登录凭据
 * @param esClient Elasticsearch 客户端连接
 * @returns 删除视频的结果
 */
export const adminDeleteVideoService = async (deleteVideoRequest: DeleteVideoRequestDto, adminUuid: string, adminToken: string, esClient: Client): Promise<DeleteVideoResponseDto> => {
	try {
		if (!checkDeleteVideoRequest(deleteVideoRequest) || !esClient || isEmptyObject(esClient)) {
			return { success: false, message: '管理员删除视频失败，参数不合法' }
		}
		if (!(await checkUserTokenByUuidService(adminUuid, adminToken)).success) {
			return { success: false, message: '管理员删除视频失败，登录校验未通过' }
		}
		const adminUid = await getUserUid(adminUuid)
		if (adminUid === undefined) {
			return { success: false, message: '管理员删除视频失败，未找到管理员的 UID' }
		}

		const session = await createAndStartSession()
		if (!session) {
			return { success: false, message: '管理员删除视频失败，无法启动事务' }
		}

		try {
			const videoId = deleteVideoRequest.videoId
			type Video = InferSchemaType<typeof VideoSchema.schemaInstance>
			const where: QueryType<Video> = { videoId, pendingReview: false }
			const archiveVideoSelect: SelectType<Video> = { _id: 0 }
			const selected = await selectDataFromMongoDB<Video>(where, archiveVideoSelect, VideoSchema.schemaInstance, VideoSchema.collectionName, { session })
			const original = selected.result?.[0]
			if (!selected.success || !original) {
				await abortAndEndSession(session)
				return { success: false, message: '管理员删除视频失败，未找到对应的已公开视频' }
			}
			// 归档读取原始记录，保留详情接口未返回的字段及分 P 数据。
			const archive = { ...original, _operatorUUID_: adminUuid, _operatorUid_: adminUid, editDateTime: Date.now() }
			const saved = await insertData2MongoDB(archive, RemovedVideoSchema.schemaInstance, RemovedVideoSchema.collectionName, { session })
			if (!saved.success) {
				await abortAndEndSession(session)
				return { success: false, message: '管理员删除视频失败，无法保存视频归档' }
			}
			const deleted = await deleteOneDataFromMongoDB(where, VideoSchema.schemaInstance, VideoSchema.collectionName, { session })
			if (!deleted.success || deleted.result?.deletedCount !== 1) {
				await abortAndEndSession(session)
				return { success: false, message: '管理员删除视频失败，未能删除视频记录' }
			}
			const removedFromIndex = await deleteDataFromElasticsearchCluster(esClient, VideoDocument.indexName, { kvid: videoId })
			if (!removedFromIndex) {
				await abortAndEndSession(session)
				return { success: false, message: '管理员删除视频失败，无法清理视频的搜索记录' }
			}
			await commitAndEndSession(session)
			return { success: true, message: '删除视频成功' }
		} catch (error) {
			await abortAndEndSession(session).catch(abortError => logging('ERROR', '管理员删除视频时回滚事务失败', abortError))
			throw error
		}
	} catch (error) {
		logging('ERROR', '管理员删除视频失败', error)
		return { success: false, message: '管理员删除视频失败' }
	}
}

/**
 * 获取待审核视频列表
 * @param adminUuid 管理员 UUID
 * @param adminToken 管理员 token
 * @returns 获取待审核视频列表的请求响应
 */
export const getPendingReviewVideoService = async (adminUuid: string, adminToken: string): Promise<PendingReviewVideoResponseDto> => {
	try {
		if (!(await checkUserTokenByUuidService(adminUuid, adminToken)).success) {
			logging('ERROR', '获取待审核视频列表失败，用户校验失败！')
			return { success: false, message: '获取待审核视频列表失败，用户校验失败！', videosCount: 0, videos: [] }
		}

		const { schemaInstance, collectionName } = VideoSchema
		const pipeline: PipelineStage[] = [
			{ $match: { pendingReview: true } },
			{ $sort: { editDateTime: -1 } },
			{ $lookup: {
				from: 'user-infos',
				localField: 'uploaderId',
				foreignField: 'uid',
				as: 'author',
				pipeline: [{ $project: { userNickname: 1, username: 1 } }],
			} },
			{ $unwind: { path: '$author', preserveNullAndEmptyArrays: true } },
			{ $project: {
				videoId: 1, videoPart: 1, title: 1, image: 1, uploadDate: 1, watchedCount: 1,
				uploaderId: 1, duration: 1, description: 1, editDateTime: 1,
				uploader: { $ifNull: ['$author.userNickname', '$author.username'] },
			} },
		]
		const result = await selectDataByAggregateFromMongoDB<PendingReviewVideoResponseDto['videos'][number]>(schemaInstance, collectionName, pipeline)
		if (!result.success || !result.result?.length) {
			return { success: false, message: '未获取到待审核视频', videosCount: 0, videos: [] }
		}
		return { success: true, message: '获取待审核视频成功', videosCount: result.result.length, videos: result.result }
	} catch (error) {
		logging('ERROR', '获取待审核视频列表时出错，获取视频出错：', error)
		return { success: false, message: '获取待审核视频列表时出错，获取视频出错', videosCount: 0, videos: [] }
	}
}

/**
 * 通过一个待审核视频
 * @param approvePendingReviewVideoRequest 通过一个待审核视频的请求载荷
 * @param adminUuid 管理员 UUID
 * @param adminToken 管理员 token
 * @param esClient 搜索服务客户端
 * @returns 通过一个待审核视频的请求响应
 */
export const approvePendingReviewVideoService = async (approvePendingReviewVideoRequest: ApprovePendingReviewVideoRequestDto, adminUuid: string, adminToken: string, esClient?: Client): Promise<ApprovePendingReviewVideoResponseDto> => {
	try {
		if (!checkApprovePendingReviewVideoRequest(approvePendingReviewVideoRequest)) {
			logging('ERROR', '通过一个待审核视频失败，参数校验失败')
			return { success: false, message: '通过一个待审核视频失败，参数校验失败' }
		}

		if (!(await checkUserTokenByUuidService(adminUuid, adminToken)).success) {
			logging('ERROR', '通过一个待审核视频失败，用户校验失败！')
			return { success: false, message: '通过一个待审核视频失败，用户校验失败！' }
		}

		try {
			const { videoId } = approvePendingReviewVideoRequest
			const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof videoSchemaInstance>
			const updatePendingReviewVideoWhere: QueryType<Video> = {
				videoId,
			}

			if (!esClient) { return { success: false, message: '通过待审核视频失败，搜索服务不可用，请重试' } }
			const allVideoFields: SelectType<Video> = {}
			const selected = await selectDataFromMongoDB<Video>(updatePendingReviewVideoWhere, allVideoFields, videoSchemaInstance, videoCollectionName)
			const video = selected.result?.[0]
			if (!selected.success || !video) { return { success: false, message: '通过待审核视频失败，视频不存在' } }

			// 先索引，再公开。索引/更新失败时仍可重试；稳定 ID 避免重复创建索引文档。
			// 即使数据库更新失败留下旧索引，公开搜索也会再次检查数据库审核状态。
			const { indexName } = VideoDocument
			const document = {
				title: video.title, description: video.description, kvid: video.videoId,
			}
			const indexed = await insertData2ElasticsearchCluster(esClient, indexName, VideoDocument.schema, document, true, String(videoId))
			if (!indexed.success) {
				return { success: false, message: '通过待审核视频失败，写入搜索索引失败' }
			}
			const updatePendingReviewVideoData: UpdateType<Video> = { pendingReview: false }
			const updatePendingReviewVideoResult = await findOneAndUpdateData4MongoDB<Video>(updatePendingReviewVideoWhere, updatePendingReviewVideoData, videoSchemaInstance, videoCollectionName)

			if (!updatePendingReviewVideoResult.success || !updatePendingReviewVideoResult.result) {
				// 投稿者可能在审核读取后撤回稿件。数据库未匹配到视频时，清理本次审核刚写入的搜索文档。
				await deleteDataFromElasticsearchCluster(esClient, indexName, { kvid: videoId })
				logging('ERROR', '通过一个待审核视频失败，更新失败')
				return { success: false, message: '通过一个待审核视频失败，更新失败' }
			}


			return { success: true, message: '通过待审核视频成功' }
		} catch (error) {
			logging('ERROR', '通过一个待审核视频时出错，请求更新时出错：', error)
			return { success: false, message: '通过一个待审核视频时出错，请求更新时出错' }
		}
	} catch (error) {
		logging('ERROR', '通过一个待审核视频时出错，未知错误：', error)
		return { success: false, message: '通过一个待审核视频时出错，未知错误' }
	}
}

/**
 * 记录用户今天观看该视频，并增加视频播放量
 * @param videoId 视频 ID
 * @param uuid 用户 UUID
 * @returns 本次递增后的播放量。今天已经观看过或记录失败时返回 undefined。
 */
const recordVideoWatchAndIncrementCount = async (videoId: number, uuid: string): Promise<number | undefined> => {
	try {
		if (!videoId || !uuid) {
			logging('ERROR', '记录视频播放失败：参数异常', undefined, { videoId, uuid })
			return undefined
		}

		const uid = await getUserUid(uuid)
		if (uid === undefined || uid === null || uid < 1) {
			logging('ERROR', '记录视频播放失败：获取用户 UID 失败', undefined, { uuid })
			return undefined
		}

		// 获取今天的开始和结束时间戳
		const { todayBeginTimestamp, todayEndTimestamp } = getTodayBeginTimestampAndEndTimestamp()
		const now = new Date().getTime()

		try {
			// 1. 记录观看记录（幂等），仅在首次观看时插入
			const { collectionName: watchRecordCollectionName, schemaInstance: watchRecordSchemaInstance } = VideoWatchRecordSchema
			type VideoWatchRecord = InferSchemaType<typeof watchRecordSchemaInstance>
			const watchRecordWhere: QueryType<VideoWatchRecord> = {
				UUID: uuid,
				uid,
				videoId,
				watchDateTime: {
					$gte: todayBeginTimestamp,
					$lte: todayEndTimestamp,
				},
			}
			const watchRecordData: VideoWatchRecord = {
				UUID: uuid,
				uid,
				videoId,
				watchDateTime: now,
				editDateTime: now,
				editBy: uuid,
				createDateTime: now,
				createBy: uuid,
			}

			const upsertWatchRecordResult = await insertIfNotExist<VideoWatchRecord>(watchRecordWhere, watchRecordData, watchRecordSchemaInstance, watchRecordCollectionName)

			// 若已存在当日观看记录，不再递增播放量
			if (!upsertWatchRecordResult.success) {
				return undefined
			}

			// 2. 增加视频播放量
			const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof videoSchemaInstance>

			// 视频已删除时，计数更新不能重新创建视频。
			const updateVideoResult = await findOneAndUpdateData4MongoDB<Video>(
				{ videoId }, { $inc: { watchedCount: 1 } },
				videoSchemaInstance, videoCollectionName,
			)
			if (!updateVideoResult.success || !updateVideoResult.result) {
				logging('ERROR', '记录视频播放失败：增加播放量失败', undefined, { videoId })
				return undefined
			}

			return updateVideoResult.result.watchedCount
		} catch (error) {
			logging('ERROR', '记录视频播放失败：执行失败', error, { videoId, uuid })
			return undefined
		}
	} catch (error) {
		logging('ERROR', '记录视频播放失败：未知错误', error, { videoId, uuid })
		return undefined
	}
}

/**
 * 检查上传的视频中的参数是否正确且无疏漏
 * @param uploadVideoRequest 上传视频请求携带的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkUploadVideoRequest = (uploadVideoRequest: UploadVideoRequestDto) => {
	// TODO // WARN 这里可能需要更安全的校验机制

	const VIDEO_CATEGORY = ['anime', 'music', 'otomad', 'tech', 'design', 'game', 'misc']
	return (
		Array.isArray(uploadVideoRequest?.videoPart) && uploadVideoRequest.videoPart.length > 0 && uploadVideoRequest.videoPart.every(checkVideoPartData)
		&& Array.isArray(uploadVideoRequest.videoTagList) && uploadVideoRequest.videoTagList.every(tag => Number.isSafeInteger(tag?.tagId))
		&& uploadVideoRequest.title
		&& uploadVideoRequest.image
		&& uploadVideoRequest.duration
		&& VIDEO_CATEGORY.includes(uploadVideoRequest.videoCategory)
		&& uploadVideoRequest.copyright
		&& uploadVideoRequest.pushToFeed !== undefined && uploadVideoRequest.pushToFeed !== null
		&& uploadVideoRequest.ensureOriginal !== undefined && uploadVideoRequest.ensureOriginal !== null
	)
}

/**
 * 检查上传的视频中的 videoPartDate 参数是否正确且无疏漏
 * @param videoPartDate 每一 P 视频的数据
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkVideoPartData = (videoPartDate: VideoPartDto) => {
	return (
		videoPartDate?.id !== undefined && videoPartDate.id !== null
		&& videoPartDate.link
		&& videoPartDate.videoPartTitle
	)
}

/**
 * 检查根据 kvid 获取视频时的 kvid 是否存在
 * @param getVideoByKvidRequest 根据 kvid 获取视频数据时携带的请求参数
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkGetVideoByKvidRequest = (getVideoByKvidRequest: GetVideoByKvidRequestDto) => {
	return (getVideoByKvidRequest.videoId !== null && getVideoByKvidRequest.videoId !== undefined)
}

/**
 * 检查根据 uid 获取视频列表时的 uid 是否存在
 * @param getVideoByUidRequest 根据 uid 获取视频列表数据时携带的请求参数
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkGetVideoByUidRequest = (getVideoByUidRequest: GetVideoByUidRequestDto) => {
	return (getVideoByUidRequest.uid !== null && getVideoByUidRequest.uid !== undefined)
}

/**
 * 检查根据关键字搜索视频的请求参数
 * @param searchVideoByKeywordRequest 根据关键字搜索视频的请求参数
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkSearchVideoByKeywordRequest = (searchVideoByKeywordRequest: SearchVideoByKeywordRequestDto) => {
	return typeof searchVideoByKeywordRequest?.keyword === 'string' && searchVideoByKeywordRequest.keyword.trim().length > 0
}

/**
 * 检查根据视频 TAG ID 搜索视频的请求载荷
 * @param searchVideoByVideoTagIdRequest 根据视频 TAG ID 搜索视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkSearchVideoByVideoTagIdRequest = (searchVideoByVideoTagIdRequest: SearchVideoByVideoTagIdRequestDto): boolean => {
	const ids = searchVideoByVideoTagIdRequest?.tagId
	return Array.isArray(ids) && ids.length > 0 && ids.every(id => Number.isSafeInteger(id))
}

/**
 * 检查删除一个视频的请求载荷
 * @param deleteVideoRequest 删除一个视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkDeleteVideoRequest = (deleteVideoRequest: DeleteVideoRequestDto): boolean => {
	return Number.isSafeInteger(deleteVideoRequest?.videoId) && deleteVideoRequest.videoId > 0
}

/**
 * 检查通过一个待审核视频的请求载荷
 * @param approvePendingReviewVideoRequest 通过一个待审核视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkApprovePendingReviewVideoRequest = (approvePendingReviewVideoRequest: ApprovePendingReviewVideoRequestDto) => {
	return (!!approvePendingReviewVideoRequest.videoId && typeof approvePendingReviewVideoRequest.videoId === 'number' && approvePendingReviewVideoRequest.videoId >= 0)
}

