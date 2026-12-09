import { Client, errors } from '@elastic/elasticsearch'
import { ClientSession, FilterQuery, InferSchemaType, PipelineStage, Types } from 'mongoose'
import { abortAndEndSession, commitAndEndSession, createAndStartSession } from '../common/MongoDBSessionTool.js'
import { editCreatorReviewVideo } from './CreatorVideoReviewService.js'
import { describeReviewVideo } from './VideoReviewAdminService.js'
import { VideoReviewError, hasReviewTargets, readReviewAssets, reviewRead, reviewTasksFilter } from './VideoReviewStore.js'
import { CreateOrUpdateBrowsingHistoryRequestDto } from '../controller/BrowsingHistoryControllerDto.js'
import { CheckVideoBlockedByKvidResponseDto, CheckVideoExistRequestDto, CheckVideoExistResponseDto, EditVideoPartDto, EditVideoRequestDto, EditVideoResponseDto, GetSelfVideosRequestDto, GetSelfVideosResponseDto, GetVideoByKvidRequestDto, GetVideoByKvidResponseDto, GetVideoByUidRequestDto, GetVideoByUidResponseDto, PendingReviewVideoResponseDto, SearchVideoByKeywordRequestDto, SearchVideoByKeywordResponseDto, SearchVideoByVideoTagIdRequestDto, SearchVideoByVideoTagIdResponseDto, ThumbVideoResponseDto, UploaderGetVideoByKvidRequestDto, UploaderGetVideoByKvidResponseDto, UploadVideoRequestDto, UploadVideoResponseDto } from '../controller/VideoControllerDto.js'
import { countDataFromMongoDB, insertData2MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB, findOneAndPlusByMongodbId, insertIfNotExist, isQueryResultsEmpty } from '../dbPool/DbClusterPool.js'
import { OrderByType, QueryType, SelectType } from '../dbPool/DbClusterPoolTypes.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { EsSchema2TsType } from '../elasticsearchPool/ElasticsearchClusterPoolTypes.js'
import { VideoDocument } from '../elasticsearchPool/template/VideoDocument.js'
import { isPartPublic, isVideoPublic, publicVideoFilter, reviewStateFields } from './ReviewStateService.js'
import { createOrUpdateBrowsingHistoryService } from './BrowsingHistoryService.js'
import { getNextSequenceValueEjectService } from './SequenceValueService.js'
import { checkUserTokenByUuidService, getUserUid } from './UserService.js'
import { buildBlockListMongooseFilter, checkBlockUserService, checkIsBlockedByOtherUserService } from './BlockService.js'
import { logging } from './loggingService.js'
import { VideoWatchRecordSchema } from '../dbPool/schema/VideoWatchRecordSchema.js'
import { checkUserHasDownvoted, checkUserHasUpvoted, getVideoDownvoteCount, getVideoUpvoteCount } from './VideoVoteService.js'
import { getTodayBeginTimestampAndEndTimestamp } from '../common/DateTool.js'
import { bindVideoAssetsService, getVideoPartLinksService, summarizeCreatorVideoStatusService, validateVideoAssetsService } from './VideoAssetService.js'

/**
 * 使用 R2 视频素材创建待审核稿件。重复提交同一批素材时返回已绑定稿件的 KVID
 * @param uploadVideoRequest 上传视频请求携带的请求载荷
 * @param uuid 当前登录用户的私有 UUID
 * @param token 当前登录用户的会话凭证
 * @returns 上传视频的结果
 */
export const uploadVideoService = async (uploadVideoRequest: UploadVideoRequestDto, uuid: string, token: string): Promise<UploadVideoResponseDto> => {
	let session: ClientSession | undefined
	try {
		if (!checkUploadVideoRequest(uploadVideoRequest)) {
			logging('ERROR', '上传视频失败，请求参数不正确')
			return { success: false, message: '上传视频失败，请求参数不正确' }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '上传视频失败，用户校验未通过')
			return { success: false, message: '上传视频失败，用户校验未通过' }
		}

		const uploaderId = await getUserUid(uuid)
		if (!uploaderId) {
			logging('ERROR', '上传视频失败，找不到上传者账号')
			return { success: false, message: '上传视频失败，找不到上传者账号' }
		}

		session = await createAndStartSession()
		if (!await validateVideoAssetsService(uploadVideoRequest, uuid, session)) {
			return { success: false, message: '投稿失败，请检查素材或重新获取上传凭证' }
		}

		const __VIDEO_SEQUENCE_EJECT__ = [9, 42, 233, 404, 2233, 10388, 10492, 114514] // 生成 KVID 时要跳过的数字
		const videoIdNextSequenceValueResult = await getNextSequenceValueEjectService('video', __VIDEO_SEQUENCE_EJECT__, 1, 1, session)
		const videoId = videoIdNextSequenceValueResult.sequenceValue
		if (videoIdNextSequenceValueResult?.success && videoId !== null && videoId !== undefined) {
			const assetIds = uploadVideoRequest.videoPart.map(part => part.assetId)
			const bindVideoAssetsResult = await bindVideoAssetsService(assetIds, uuid, videoId, session)
			if (bindVideoAssetsResult.bound === false) {
				if (bindVideoAssetsResult.existingVideoId !== undefined) {
					logging('WARN', '视频重复投稿，返回已绑定的既有稿件', undefined, { existingVideoId: bindVideoAssetsResult.existingVideoId })
					return { success: true, videoId: bindVideoAssetsResult.existingVideoId, message: '视频已投稿' }
				}
				logging('ERROR', '视频上传失败，视频素材已被其他稿件使用', undefined, { videoId })
				return { success: false, message: '投稿失败，视频素材已被其他稿件使用' }
			}

			// 准备视频数据
			const nowDate = new Date().getTime()
			const title = uploadVideoRequest.title
			const description = uploadVideoRequest.description
			const videoCategory = uploadVideoRequest.videoCategory
			const videoPart = uploadVideoRequest.videoPart.map(({ id, videoPartTitle, assetId }) => ({
				_id: new Types.ObjectId(),
				id,
				videoPartTitle,
				assetId,
				editDateTime: nowDate,
				...reviewStateFields('pending'),
			}))
			const image = uploadVideoRequest.image === 'default' ? process.env.VIDEO_DEFAULT_COVER || '' : uploadVideoRequest.image
			const coverAssetId = uploadVideoRequest.image.match(/\/covers?\/([a-f0-9]{32})\.jpg$/)?.[1]
			const videoTagList = uploadVideoRequest.videoTagList.map(tag => ({ ...tag, editDateTime: nowDate }))

			// 准备上传到 MongoDB 的数据
			const { collectionName, schemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof schemaInstance>

			const video: Video = {
				videoId,
				videoPart: videoPart as Video['videoPart'], // TODO: Mongoose issue: #12420
				title,
				image,
				coverAssetId,
				uploadDate: nowDate,
				watchedCount: 0,
				uploaderUUID: uuid,
				uploaderId,
				duration: uploadVideoRequest.duration,
				description,
				videoCategory,
				copyright: uploadVideoRequest.copyright,
				originalAuthor: uploadVideoRequest.originalAuthor,
				originalLink: uploadVideoRequest.originalLink,
				pushToFeed: uploadVideoRequest.pushToFeed,
				ensureOriginal: uploadVideoRequest.ensureOriginal,
				videoTagList: videoTagList as Video['videoTagList'], // TODO: Mongoose issue: #12420
				...reviewStateFields('pending'),
				reviewVersion: 1,
				isLocked: false,
				editDateTime: nowDate,
			}

			// 待审核视频只保存到数据库，审核通过后才写入搜索索引。
			const insert2MongoDBResult = await insertData2MongoDB<Video>(video, schemaInstance, collectionName, { session })
			if (insert2MongoDBResult.success) {
				await commitAndEndSession(session)
				session = undefined
				return { success: true, videoId, message: '视频上传成功' }
			}
			logging('ERROR', '视频上传失败，数据无法导入数据库')
			return { success: false, message: '视频上传失败，无法记录视频信息' }
		}
		logging('ERROR', '获取视频自增 ID 失败', undefined, { uploadVideoRequest })
		return { success: false, message: '视频上传失败，获取视频 ID 失败' }
	} catch (error) {
		logging('ERROR', '视频上传失败：', error)
		return { success: false, message: '视频上传失败' }
	} finally {
		if (session) {
			if (session.inTransaction()) {
				await abortAndEndSession(session).catch(err => logging('ERROR', '回滚视频上传事务失败', err, undefined, { recordingLogs: false }))
			} else {
				await session.endSession().catch(err => logging('ERROR', '关闭视频上传会话失败', err, undefined, { recordingLogs: false }))
			}
		}
	}
}

/**
 * 在创作者身份与稿件版本校验后保存编辑。
 * @param request 编辑请求
 * @param uploaderUuid 创作者 UUID
 * @param uploaderToken 创作者会话
 * @param requestBody 原始请求体，用于校验幂等重放
 * @returns 编辑结果
 */
export const editVideoService = async (request: EditVideoRequestDto, uploaderUuid: string, uploaderToken: string, requestBody?: Record<string, unknown>): Promise<EditVideoResponseDto> => {
	try {
		if (!checkEditVideoRequest(request) || (request.videoPart !== undefined && !checkEditVideoPartList(request.videoPart))) {
			return { success: false, code: 'INVALID_REQUEST', message: '编辑视频信息失败，参数不合法' }
		}
		if (!(await checkUserTokenByUuidService(uploaderUuid, uploaderToken)).success) {
			return { success: false, code: 'UNAUTHENTICATED', message: '请先登录' }
		}
		return await editCreatorReviewVideo({ uuid: uploaderUuid, uid: await getUserUid(uploaderUuid) }, { ...request, requestBody })
	} catch (error) {
		if (error instanceof VideoReviewError) {
			return { success: false, code: error.code, message: error.message }
		}
		logging('ERROR', '编辑视频信息失败', error, { videoId: request.videoId })
		return { success: false, message: '编辑视频信息失败' }
	}
}
/**
 * 获取主页视频 // TODO 应该使用推荐算法，而不是获取最后上传的 100 个视频
 * @returns 获取主页视频的请求响应
 */
export const getThumbVideoService = async (uid?: number, uuid?: string, userDataBootstrapHint?: string): Promise<ThumbVideoResponseDto> => {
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
					attr: 'videoTagList.tagId',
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
			{ uid, uuid, userDataBootstrapHint },
		)

		const getThumbVideoPipeline: PipelineStage[] = [
			{ $match: publicVideoFilter },
			{
				$lookup: {
					from: 'user-infos',
					localField: 'uploaderUUID',
					foreignField: 'UUID',
					as: 'uploader_info',
				},
			},
			...blockListFilter.filter,
			{
				$unwind: '$uploader_info',
			},
			{ $set: { publicationTime: { $ifNull: ['$publishedAt', '$uploadDate'] } } },
			{ $sort: { publicationTime: -1, videoId: -1 } },
			{ $limit: 100 },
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

			const result = await selectDataByAggregateFromMongoDB<ThumbVideo>(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline, { readPreference: 'primary' })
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
 * @param getVideoByKvidRequest 根据视频 ID (KVID) 检查视频是否存在的请求载荷
 * @returns 视频是否存在
 */
export const checkVideoExistByKvidService = async (checkVideoExistRequestDto: CheckVideoExistRequestDto): Promise<CheckVideoExistResponseDto> => {
	try {
		if (checkGetVideoByKvidRequest(checkVideoExistRequestDto)) {
			const { collectionName, schemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof schemaInstance>
			const where: FilterQuery<Video> = {
				videoId: checkVideoExistRequestDto.videoId,
				...publicVideoFilter,
			}
			const select: SelectType<Video> = {
				videoId: 1,
			}
			try {
				const result = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName, { readPreference: 'primary' })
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
 */
export const checkVideoBlockedByKvidService = async (videoId: number, selectorUuid: string, selectorToken: string): Promise<CheckVideoBlockedByKvidResponseDto> => {
	try {
		const isBlocked = false
		let isBlockedByOther = false
		let isHidden = false

		const { collectionName, schemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof schemaInstance>
		const where: FilterQuery<Video> = {
			videoId,
			...publicVideoFilter,
		}
		const select: SelectType<Video> = {
			uploaderUUID: 1,
		}
		const videoResult = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName, { readPreference: 'primary' })
		if (!videoResult.success || !videoResult.result || videoResult.result.length === 0) {
			const errorMessage = '检查视频是否被屏蔽失败，未找到对应的视频'
			logging('ERROR', errorMessage, undefined, { videoId, selectorUuid })
			return { success: false, message: errorMessage }
		}
		const video = videoResult.result?.[0]
		const uploaderUUID = video.uploaderUUID
		if (!uploaderUUID) {
			const errorMessage = '检查视频是否被屏蔽失败，视频上传者 UID 为空'
			logging('ERROR', errorMessage, undefined, { videoId, selectorUuid })
			return { success: false, message: errorMessage }
		}
		const targetUid = await getUserUid(uploaderUUID)
		if (!targetUid) {
			const errorMessage = '检查视频是否被屏蔽失败，视频上传者 UID 不存在'
			logging('ERROR', errorMessage, undefined, { videoId, selectorUuid })
			return { success: false, message: errorMessage }
		}

		const checkBlockUserResult = await checkBlockUserService({ uid: targetUid }, selectorUuid, selectorToken)
		const checkIsBlockedByOtherUserResult = await checkIsBlockedByOtherUserService({ targetUid }, selectorUuid, selectorToken)
		if (!checkBlockUserResult.success && !checkIsBlockedByOtherUserResult.success) {
			const errorMessage = '检查视频是否被屏蔽失败，无法检查用户是否被屏蔽'
			logging('ERROR', errorMessage, undefined, { videoId, selectorUuid })
			return { success: false, message: errorMessage }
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
		const errorMessage = '检查视频是否被屏蔽失败，未知错误'
		logging('ERROR', errorMessage, error, { videoId, selectorUuid })
		return { success: false, message: errorMessage }
	}
}

/**
 * 根据 kvid 获取视频详细信息（用户打开某个视频页面）
 * @param uploadVideoRequest 根据 kvid 获取视频的请求携带的请求载荷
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
			const errorMessage = '视频页 - 必要的请求参数为空'
			logging('ERROR', errorMessage, undefined, { getVideoByKvidRequest, selectorUuid })
			return { success: false, message: errorMessage, isBlocked: false, isBlockedByOther, isHidden }
		}

		// 构建视频查询 Pipeline
		const getThumbVideoPipeline: PipelineStage[] = [
			{
				$match: {
					videoId, // 通过 videoId 过滤视频
					...publicVideoFilter,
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
				$lookup: {
					from: 'followings',
					let: {
						uploaderUUID: '$uploaderUUID',
					},
					pipeline: [
						{
							$match: {
								$expr: {
									$and: [
										{
											$eq: ['$followingUuid', '$$uploaderUUID'],
										},
										{
											$eq: ['$followerUuid', selectorUuid],
										},
									],
								},
							},
						},
						{
							$limit: 1,
						},
					],
					as: 'following_info',
				},
			},
			{
				$unwind: '$uploader_info', // 平铺上传者信息
			},
			{
				$project: {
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
						isSelf: {
							$eq: ['$uploaderUUID', selectorUuid ?? null],
						},
						isFollowing: {
							$gt: [{ $size: '$following_info' }, 0],
						},
					},
				},
			},
		]

		try {
			// 使用 Pipeline 查询视频及上传者数据
			const result = await selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline, { readPreference: 'primary' })
			type PublicVideo = Omit<NonNullable<GetVideoByKvidResponseDto['video']>, 'videoPart'>
				& Pick<InferSchemaType<typeof videoSchemaInstance>, 'videoPart'>
			const video = result.result?.[0] as PublicVideo | undefined
			if (!result.success || !video) {
				const errorMessage = '视频页 - 获取到的视频结果或视频数组为空'
				logging('ERROR', errorMessage, undefined, { getVideoByKvidRequest, selectorUuid })
				return { success: false, message: errorMessage, isBlocked: false, isBlockedByOther, isHidden }
			}

			// 获取视频的点赞和点踩总数
			const videoUpvoteCountPromise = getVideoUpvoteCount(videoId)
			const videoDownvoteCountPromise = getVideoDownvoteCount(videoId)
			const [videoUpvoteCount, videoDownvoteCount] = await Promise.all([videoUpvoteCountPromise, videoDownvoteCountPromise])
			video.videoUpvoteCount = videoUpvoteCount
			video.videoDownvoteCount = videoDownvoteCount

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
				const watchCountIncremented = await recordVideoWatchAndIncrementCount(videoId, selectorUuid)
				if (watchCountIncremented) {
					// 如果成功增加播放量，更新返回的视频信息中的播放量
					video.watchedCount = (video.watchedCount || 0) + 1
				}

				// 6. 存储浏览历史记录
				const createOrUpdateBrowsingHistoryRequest: CreateOrUpdateBrowsingHistoryRequestDto = {
					uuid: selectorUuid,
					category: 'video',
					id: String(video.videoId),
				}
				await createOrUpdateBrowsingHistoryService(createOrUpdateBrowsingHistoryRequest, selectorUuid, selectorToken)

				// 7. 获取用户是否对该视频点过赞或踩
				const userHasUpvotedPromise = checkUserHasUpvoted(videoId, selectorUuid)
				const userHasDownvotedPromise = checkUserHasDownvoted(videoId, selectorUuid)

				const [userHasUpvoted, userHasDownvoted] = await Promise.all([userHasUpvotedPromise, userHasDownvotedPromise])

				video.userHasUpvoted = userHasUpvoted
				video.userHasDownvoted = userHasDownvoted
			}

			// 待审核的新增分 P 在签发播放链接前过滤。
			const publicParts = video.videoPart.filter(isPartPublic)
			return {
				success: true,
				message: '视频页 - 获取视频成功',
				video: { ...video, videoPart: await getVideoPartLinksService(publicParts, !isBlockedByOther) },
				isBlocked: false,
				isBlockedByOther,
				isHidden,
			}
		} catch (error) {
			const errorMessage = '视频页 - 视频查询时出错'
			logging('ERROR', errorMessage, error, { getVideoByKvidRequest, selectorUuid })
			return { success: false, message: errorMessage, isBlocked: false, isBlockedByOther, isHidden }
		}
	} catch (error) {
		const errorMessage = '视频页 - 获取视频时出错，未知错误'
		logging('ERROR', errorMessage, error, { getVideoByKvidRequest, selectorUuid })
		return { success: false, message: errorMessage, isBlocked: false, isBlockedByOther: false, isHidden: false }
	}
}

/**
 * 视频发布者根据 kvid 获取视频详细信息
 * @param uploadVideoRequest 视频发布者根据 kvid 获取视频详细信息的请求载荷
 * @returns 视频数据
 */
export const uploaderGetVideoByKvidService = async (uploaderGetVideoByKvidRequest: UploaderGetVideoByKvidRequestDto, uploaderUuid: string, uploaderToken: string): Promise<UploaderGetVideoByKvidResponseDto> => {
	try {
		const { videoId } = uploaderGetVideoByKvidRequest
		const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema

		// let isHidden = false
		// let isBlockedByOther = false

		// 判断请求参数是否合法
		if (!checkUploaderGetVideoByKvidRequest(uploaderGetVideoByKvidRequest)) {
			const errorMessage = '视频发布者根据 kvid 获取视频详细信息失败，参数不合法'
			logging('ERROR', errorMessage, undefined, { uploaderGetVideoByKvidRequest })
			return { success: false, message: errorMessage }
		}


		if (!(await checkUserTokenByUuidService(uploaderUuid, uploaderToken)).success) {
			const errorMessage = '视频发布者根据 kvid 获取视频详细信息失败，用户校验未通过'
			logging('ERROR', errorMessage, undefined, { uploaderGetVideoByKvidRequest, uploaderUuid })
			return { success: false, message: errorMessage }
		}

		// 构建视频查询 Pipeline
		const getThumbVideoPipeline: PipelineStage[] = [
			{
				$match: { // 通过 videoId 和 uploaderUUID 过滤视频，只会获得创作者的视频
					videoId,
					uploaderUUID: uploaderUuid,
					deletedAt: null,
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
			{
				$project: {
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
					videoCategory: 1,
					copyright: 1,
					videoTagList: 1,
					originalAuthor: 1,
					originalLink: 1,
					pushToFeed: 1,
					ensureOriginal: 1,
					uploaderInfo: {
						uid: '$uploader_info.uid',
						username: '$uploader_info.username',
						userNickname: '$uploader_info.userNickname',
						avatar: '$uploader_info.avatar',
						userBannerImage: '$uploader_info.userBannerImage',
						signature: '$uploader_info.signature',
						isSelf: { $literal: true },
						isFollowing: { $literal: false },
					},
				},
			},
		]

		try {
			// 使用 Pipeline 查询视频及上传者数据
			const [result, rows] = await Promise.all([
				selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline, { readPreference: 'primary' }),
				reviewRead(VideoSchema, { videoId, uploaderUUID: uploaderUuid, deletedAt: null }),
			])
			const video = result.result?.[0] as (UploaderGetVideoByKvidResponseDto['video'])
			const storedVideo = rows[0]
			if (!result.success || !video || !storedVideo) {
				logging('ERROR', '视频页 - 获取到的视频结果或视频数组为空')
				return { success: false, message: '视频页 - 未获取到视频' }
			}

			// 查询视频点赞/点踩信息
			const videoUpvoteCountPromise = getVideoUpvoteCount(videoId)
			const videoDownvoteCountPromise = getVideoDownvoteCount(videoId)
			const userHasUpvotedPromise = checkUserHasUpvoted(videoId, uploaderUuid)
			const userHasDownvotedPromise = checkUserHasDownvoted(videoId, uploaderUuid)

			const [videoUpvoteCount, videoDownvoteCount, userHasUpvoted, userHasDownvoted] = await Promise.all([videoUpvoteCountPromise, videoDownvoteCountPromise, userHasUpvotedPromise, userHasDownvotedPromise])

			video.videoUpvoteCount = videoUpvoteCount
			video.videoDownvoteCount = videoDownvoteCount
			video.userHasUpvoted = userHasUpvoted
			video.userHasDownvoted = userHasDownvoted

			const assets = await readReviewAssets([storedVideo])
			const { videoPart: reviewParts, ...review } = describeReviewVideo(storedVideo, assets)
			const publiclyVisible = isVideoPublic(storedVideo)
			return {
				success: true,
				message: '视频页 - 获取视频成功',
				video: {
					...video,
					...review,
					title: storedVideo.title,
					image: storedVideo.image,
					description: storedVideo.description ?? undefined,
					videoTagList: storedVideo.videoTagList,
					videoCategory: storedVideo.videoCategory,
					copyright: storedVideo.copyright,
					originalAuthor: storedVideo.originalAuthor ?? undefined,
					originalLink: storedVideo.originalLink ?? undefined,
					pushToFeed: storedVideo.pushToFeed,
					ensureOriginal: storedVideo.ensureOriginal,
					videoPart: reviewParts.map((part, index) => ({
						...part,
						link: publiclyVisible && part.reviewStatus === 'approved' ? storedVideo.videoPart[index]?.link ?? '' : '',
						pendingReview: part.reviewStatus === 'pending',
					})),
				},
			}
		} catch (error) {
			const errorMessage = '视频发布者根据 kvid 获取视频详细信息时出错，查询视频时出错'
			logging('ERROR', errorMessage, error, { uploaderGetVideoByKvidRequest, uploaderUuid })
			return { success: false, message: errorMessage }
		}
	} catch (error) {
		const errorMessage = '视频发布者根据 kvid 获取视频详细信息失败，未知错误'
		logging('ERROR', errorMessage, error, { uploaderGetVideoByKvidRequest, uploaderUuid })
		return { success: false, message: errorMessage }
	}
}

/**
 * 根据 UID 获取该用户上传的视频
 * @param getVideoByUidRequest 根据 UID 获取该用户上传的视频的请求 UID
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
		const where: FilterQuery<Video> = {
			uploaderId: uid,
			...publicVideoFilter,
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

		const orderBy: OrderByType<Video> = {
			editDateTime: -1,
		}
		try {
			const result = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName, { readPreference: 'primary' }, orderBy)
			const videoResult = result.result
			if (!result.success || !videoResult) {
				logging('ERROR', '根据 UID 获取视频失败，获取的结果失败或为空')
				return { success: false, message: '根据 UID 获取视频失败，获取的结果失败或为空', videosCount: 0, videos: [], isBlockedByOther, isBlocked: false, isHidden }
			}

			const videoResultLength = videoResult?.length

			if (videoResultLength <= 0) {
				return { success: true, message: '该用户似乎未上传过视频', videosCount: 0, videos: [], isBlockedByOther, isBlocked: false, isHidden }
			}

			const videos = videoResult.map(video => ({
				...video,
				videoPart: video.videoPart?.filter(isPartPublic).map(({ id, _id, videoPartTitle }) => ({ id, partId: _id?.toHexString(), videoPartTitle })),
			}))
			return { success: true, message: '根据 UID 获取视频成功', videosCount: videoResultLength, videos, isBlockedByOther, isBlocked: false, isHidden }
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
 * 根据关键字在 Elasticsearch 中搜索视频
 * @param searchVideoByKeywordRequest 请求参数，搜索的关键字
 * @param client Elasticsearch 连接客户端
 * @returns 搜索视频的请求结果
 */
export const searchVideoByKeywordService = async (searchVideoByKeywordRequest: SearchVideoByKeywordRequestDto, client: Client | undefined): Promise<SearchVideoByKeywordResponseDto> => {
	const { keyword: rawKeyword, page = 1, pageSize = 10 } = searchVideoByKeywordRequest
	const keyword = rawKeyword.trim()
	const from = (page - 1) * pageSize
	const end = from + pageSize
	const window = Math.ceil(end * 1.5)
	if (!client || !checkSearchVideoByKeywordRequest({ keyword }) || !Number.isSafeInteger(page) || page < 1
		|| !Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 50 || end > 5_000) {
		return { success: false, message: '视频搜索参数不合法', videosCount: 0, videos: [] }
	}

	type IndexedVideo = EsSchema2TsType<typeof VideoDocument.schema>
	type Video = InferSchemaType<typeof VideoSchema.schemaInstance>
	type SearchVideo = SearchVideoByKeywordResponseDto['videos'][number] & Pick<Video, 'videoCategory' | 'videoTagList'>
	const tagNames = (tags: IndexedVideo['videoTagList'] | Video['videoTagList']): string => JSON.stringify(tags.flatMap(
		tag => tag.tagNameList.flatMap(names => names.tagName.map(name => name.name)),
	))
	try {
		const videos = new Map<number, SearchVideoByKeywordResponseDto['videos'][number]>()
		let indexTotal = 0
		let processed = 0
		// 先按索引次序验证候选，再按已公开结果分页，避免前一页补取的候选在下一页重复。
		for (const offset of [0, window]) {
			const batchSize = Math.min(window, 10_000 - offset)
			const matches = await client.search<IndexedVideo>({
				index: VideoDocument.indexName,
				from: offset,
				size: batchSize,
				track_total_hits: true,
				collapse: { field: 'kvid' },
				sort: [{ _score: { order: 'desc' } }, { kvid: 'desc' }],
				query: { bool: {
					must: { simple_query_string: { query: keyword, fields: ['title^3', 'description', 'videoCategory', 'videoTagList.tagNameList.tagName.name', 'kvid'], lenient: true } },
					must_not: { term: { searchable: false } },
				} },
			}, { requestTimeout: 5_000, maxRetries: 0 })
			if (matches.timed_out) { throw new Error('搜索请求超时') }
			const { total, hits } = matches.hits
			indexTotal = typeof total === 'number' ? total : total?.value ?? 0
			processed += hits.length
			const candidates = hits.flatMap(hit => hit._source && Number.isSafeInteger(hit._source.kvid) ? [hit._source] : [])
			if (!candidates.length) { break }

			const result = await selectDataByAggregateFromMongoDB(VideoSchema.schemaInstance, VideoSchema.collectionName, [
				{ $match: { ...publicVideoFilter, videoId: { $in: candidates.map(candidate => candidate.kvid) } } },
				{ $lookup: { from: 'user-infos', localField: 'uploaderUUID', foreignField: 'UUID', as: 'uploader_info' } },
				{ $unwind: { path: '$uploader_info', preserveNullAndEmptyArrays: true } },
				{ $project: {
					videoId: 1, title: 1, image: 1, uploadDate: 1, watchedCount: 1, uploaderId: 1, duration: 1,
					description: 1, videoCategory: 1, videoTagList: 1, uploader: '$uploader_info.username', uploaderNickname: '$uploader_info.userNickname',
				} },
			], { readPreference: 'primary' })
			if (!result.success || !result.result) { throw new Error(result.message) }
			const currentVideos = new Map(result.result.map(video => [video.videoId, video as SearchVideo]))
			for (const candidate of candidates) {
				const current = currentVideos.get(candidate.kvid)
				if (!current || current.title !== candidate.title || (current.description ?? '') !== (candidate.description ?? '')
					|| current.videoCategory !== candidate.videoCategory || tagNames(current.videoTagList ?? []) !== tagNames(candidate.videoTagList ?? [])) { continue }
				const { videoTagList: _tags, videoCategory: _category, ...card } = current
				videos.set(current.videoId, card)
			}
			if (videos.size >= end || hits.length < batchSize) { break }
		}
		const pageVideos = [...videos.values()].slice(from, end)
		const approximateTotal = processed ? Math.max(videos.size, Math.round(videos.size * indexTotal / processed)) : 0
		return { success: true, videosCount: pageVideos.length, videos: pageVideos, approximateTotal }
	} catch (error) {
		if (error instanceof errors.ResponseError && error.statusCode === 404) {
			return { success: true, videosCount: 0, videos: [], approximateTotal: 0 }
		}
		logging('ERROR', '视频搜索暂时失败', undefined, { reason: error instanceof Error ? error.name : '查询失败' }, { recordingLogs: false })
		return { success: false, message: '视频搜索暂时失败', videosCount: 0, videos: [] }
	}
}

/**
 * 根据视频 TAG ID 搜索视频数据
 * @param searchVideoByVideoTagIdRequest 根据视频 TAG ID 搜索视频的请求载荷
 * @returns 通过视频 TAG ID 获取视频的请求响应
 */
export const searchVideoByVideoTagIdService = async (searchVideoByVideoTagIdRequest: SearchVideoByVideoTagIdRequestDto): Promise<SearchVideoByVideoTagIdResponseDto> => {
	try {
		if (checkSearchVideoByVideoTagIdRequest(searchVideoByVideoTagIdRequest)) {
			const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof videoSchemaInstance>
			const where: FilterQuery<Video> = {
				...publicVideoFilter,
				videoTagList: {
					$all: searchVideoByVideoTagIdRequest.tagId.map(tagId => ({ $elemMatch: { tagId } })),
				},
			}
			try {
				const result = await selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, [
					{ $match: where },
					{ $lookup: { from: 'user-infos', localField: 'uploaderId', foreignField: 'uid', as: 'uploader_info' } },
					{ $unwind: { path: '$uploader_info', preserveNullAndEmptyArrays: true } },
					{ $project: {
						_id: 0, videoId: 1, videoPart: 1, title: 1, image: 1, uploadDate: 1, watchedCount: 1, uploaderId: 1,
						duration: 1, description: 1, editDateTime: 1, videoCategory: 1, copyright: 1, videoTagList: 1,
						uploaderInfo: {
							uid: '$uploader_info.uid', username: '$uploader_info.username', userNickname: '$uploader_info.userNickname',
							avatar: '$uploader_info.avatar', userBannerImage: '$uploader_info.userBannerImage', signature: '$uploader_info.signature',
						},
					} },
				], { readPreference: 'primary' })
				const videoResult = result.result
				if (result.success && videoResult) {
					const videoList = videoResult.map(video => ({
						...video,
						videoPart: video.videoPart?.filter(isPartPublic).map(({ id, _id, videoPartTitle }) => ({ id, partId: _id?.toHexString(), videoPartTitle })),
					}))

					if (videoList) {
						if (videoList.length > 0) {
							return { success: true, message: '通过 TAG ID 搜索视频成功', videosCount: videoList.length, videos: videoList }
						} else {
							return { success: true, message: '通过 TAG ID 搜索未找到视频', videosCount: 0, videos: [] }
						}
					} else {
						logging('ERROR', '通过 TAG ID 搜索时出错，搜索结果为空')
						return { success: true, message: '通过 TAG ID 搜索时出错，整理后的搜索结果为空', videosCount: 0, videos: [] }
					}
				} else {
					logging('ERROR', '通过 TAG ID 搜索时出错，搜索结果为空')
					return { success: false, message: '通过 TAG ID 搜索时出错，搜索结果为空', videosCount: 0, videos: [] }
				}
			} catch (error) {
				logging('ERROR', '通过 TAG ID 搜索时出错，搜索视频出错：', error)
				return { success: false, message: '通过 TAG ID 搜索时出错，搜索视频出错', videosCount: 0, videos: [] }
			}
		} else {
			logging('ERROR', '无法通过 TAG ID 获取视频，请求参数不合法')
			return { success: false, message: '无法通过 TAG ID 获取视频，请求参数不合法', videosCount: 0, videos: [] }
		}
	} catch (error) {
		logging('ERROR', '无法通过 TAG ID 获取视频，未知异常：', error)
		return { success: false, message: '无法通过 TAG ID 获取视频，未知异常', videosCount: 0, videos: [] }
	}
}

/**
 * 分页获取当前登录创作者名下的稿件及其转码/审核状态
 * @param getSelfVideosRequest 分页获取创作者稿件的请求载荷
 * @param uuid 当前登录用户的私有 UUID
 * @param token 当前登录用户的会话凭证
 * @returns 当前页的创作者稿件状态列表和稿件总数
 */
export const getSelfVideosService = async (getSelfVideosRequest: GetSelfVideosRequestDto, uuid?: string, token?: string): Promise<GetSelfVideosResponseDto> => {
	try {
		if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
			return { success: false, message: '请先登录', videosCount: 0, videos: [] }
		}

		const { page, pageSize } = getSelfVideosRequest.pagination
		if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize) || pageSize < 1) {
			return { success: false, message: '获取我的投稿列表失败，分页参数不合法', videosCount: 0, videos: [] }
		}

		const { collectionName, schemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof schemaInstance>
		const where: FilterQuery<Video> = { uploaderUUID: uuid, deletedAt: null }
		// uploadDate 可能重复，追加唯一的 videoId 作为次排序键，保证翻页时不重复、不遗漏
		const orderBy: OrderByType<Video> = { uploadDate: -1, videoId: -1 }
		// 稿件总数与当前页使用同一主节点读取，避免副本延迟导致总数与列表不一致
		const [countResult, result] = await Promise.all([
			countDataFromMongoDB<Video>(where, schemaInstance, collectionName, { readPreference: 'primary' }),
			selectDataFromMongoDB<Video>(where, {}, schemaInstance, collectionName, { readPreference: 'primary' }, orderBy, { page, pageSize }),
		])
		if (!countResult.success || countResult.result === undefined || !result.success || !result.result) {
			logging('ERROR', '获取我的投稿列表失败', result.error instanceof Error ? result.error : undefined, { message: result.message })
			return { success: false, message: '获取我的投稿列表失败', videosCount: 0, videos: [] }
		}

		const [statuses, assets] = await Promise.all([summarizeCreatorVideoStatusService(result.result, uuid), readReviewAssets(result.result)])
		const videos = result.result.map((video, index) => {
			const { videoPart: parts, ...review } = describeReviewVideo(video, assets)
			const processing = statuses[index]
			const publishStatus = review.isLocked ? 'locked' : review.reviewStatus === 'rejected' ? 'rejected'
				: review.reviewStatus === 'approved' ? 'published' : review.assetState === 'failed' ? 'transcode_failed'
				: review.assetState === 'waiting' ? 'transcoding' : 'pending_review'
			return {
				videoId: video.videoId,
				title: video.title,
				image: video.image,
				uploadDate: video.uploadDate,
				watchedCount: video.watchedCount,
				uploaderId: video.uploaderId,
				duration: video.duration,
				description: video.description,
				pendingReview: video.pendingReview,
				...processing,
				...review,
				publishStatus,
				partStatuses: processing.partStatuses.map((part, partIndex) => ({ ...part, ...parts[partIndex] })),
			} satisfies GetSelfVideosResponseDto['videos'][number]
		})

		return {
			success: true,
			message: '获取我的投稿列表成功',
			videosCount: countResult.result,
			videos,
		}
	} catch (error) {
		logging('ERROR', '获取我的投稿列表失败：', error)
		return { success: false, message: '获取我的投稿列表失败', videosCount: 0, videos: [] }
	}
}

/**
 * 旧审核列表返回稿件标识、状态和版本，预览由独立接口签发。
 * @param adminUuid 管理员 UUID
 * @param adminToken 管理员会话
 * @returns 待审稿件列表
 */
export const getPendingReviewVideoService = async (adminUuid: string, adminToken: string): Promise<PendingReviewVideoResponseDto> => {
	try {
		if (!(await checkUserTokenByUuidService(adminUuid, adminToken)).success) {
			return { success: false, videos: [], videosCount: 0, message: '请先登录' }
		}
		const rows = await reviewRead(VideoSchema, { $and: [reviewTasksFilter, { isLocked: { $ne: true }, uploaderUUID: { $ne: adminUuid } }] }, undefined, { uploadDate: 1 }, { page: 1, pageSize: 100 })
		const videos = rows.filter(hasReviewTargets).map(video => ({
			videoId: video.videoId, title: video.title, image: video.image, uploaderId: video.uploaderId, uploaderUUID: video.uploaderUUID,
			uploadDate: video.uploadDate, watchedCount: video.watchedCount, duration: video.duration, pendingReview: video.pendingReview,
			reviewVersion: video.reviewVersion ?? 1,
			videoPart: video.videoPart.map(part => ({ id: part.id, partId: String(part._id ?? ''), videoPartTitle: part.videoPartTitle, pendingReview: part.pendingReview ?? undefined, link: '' })),
		}))
		return { success: true, videos, videosCount: videos.length }
	} catch (error) {
		logging('ERROR', '获取待审核视频列表失败', error)
		return { success: false, videos: [], videosCount: 0, message: '获取待审核稿件失败' }
	}
}
/**
 * 记录用户今天观看该视频，并增加视频播放量
 * @param videoId 视频 ID
 * @param uuid 用户 UUID
 * @returns 返回是否成功增加播放量（如果今天已经观看过，返回 false，表示没有增加播放量）
 */
const recordVideoWatchAndIncrementCount = async (videoId: number, uuid: string): Promise<boolean> => {
	try {
		if (!videoId || !uuid) {
			logging('ERROR', '记录视频播放失败：参数异常', undefined, { videoId, uuid })
			return false
		}

		const uid = await getUserUid(uuid)
		if (uid === undefined || uid === null || uid < 1) {
			logging('ERROR', '记录视频播放失败：获取用户 UID 失败', undefined, { uuid })
			return false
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
				logging('ERROR', '记录视频播放失败：本日已经存在记录，或插入观看记录失败', undefined, { videoId, uuid, now, todayBeginTimestamp, todayEndTimestamp })
				return false
			}

			// 2. 增加视频播放量
			const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
			type Video = InferSchemaType<typeof videoSchemaInstance>

			const selectVideoMongoDBObjectIdWhere: QueryType<Video> = { videoId }
			const selectVideoMongoDBObjectIdSelect: SelectType<Video> = { videoId: 1, _id: 0 }

			const videoMongoDBObjectIdResult = await selectDataFromMongoDB< Video, SelectType<Video> >(
				selectVideoMongoDBObjectIdWhere,
				selectVideoMongoDBObjectIdSelect,
				videoSchemaInstance,
				videoCollectionName,
			)

			if (isQueryResultsEmpty(videoMongoDBObjectIdResult) || !('_id' in videoMongoDBObjectIdResult.result[0]) || !videoMongoDBObjectIdResult.result[0]._id || typeof videoMongoDBObjectIdResult.result[0]._id !== 'string') {
				logging('ERROR', '记录视频播放失败：未找到对应视频', undefined, { videoId, uuid })
				return false
			}

			// 使用找到的 _id 来增加播放量
			const updateVideoResult = await findOneAndPlusByMongodbId<Video, 'watchedCount'>(videoMongoDBObjectIdResult.result[0]._id, 'watchedCount', videoSchemaInstance, videoCollectionName, 1)

			if (!updateVideoResult.success || updateVideoResult.result === undefined) {
				logging('ERROR', '记录视频播放失败：增加播放量失败', undefined, { videoId, uuid })
				return false
			}

			return true
		} catch (error) {
			logging('ERROR', '记录视频播放失败：执行失败', error, { videoId, uuid })
			return false
		}
	} catch (error) {
		logging('ERROR', '记录视频播放失败：未知错误', error, { videoId, uuid })
		return false
	}
}

/**
 * 检查新投稿参数和各分 P 的 R2 素材 ID
 * @param uploadVideoRequest 上传视频请求携带的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkUploadVideoRequest = (uploadVideoRequest: UploadVideoRequestDto): boolean => {
	const { videoPart, title, image, duration, videoCategory, copyright, videoTagList, pushToFeed, ensureOriginal } = uploadVideoRequest
	return Array.isArray(videoPart) && videoPart.length > 0 && videoPart.every(part =>
		typeof part === 'object' && part !== null && Number.isSafeInteger(part.id) && part.id >= 0
		&& typeof part.videoPartTitle === 'string' && Boolean(part.videoPartTitle.trim())
		&& typeof part.assetId === 'string' && /^[a-f0-9]{32}$/.test(part.assetId) && !('link' in part),
	) && new Set(videoPart.map(part => part.id)).size === videoPart.length
		&& typeof title === 'string' && Boolean(title.trim()) && typeof image === 'string' && Boolean(image.trim())
		&& Number.isFinite(duration) && duration > 0 && ['anime', 'music', 'otomad', 'tech', 'design', 'game', 'misc'].includes(videoCategory)
		&& typeof copyright === 'string' && Boolean(copyright) && Array.isArray(videoTagList)
		&& typeof pushToFeed === 'boolean' && typeof ensureOriginal === 'boolean'
}

/**
 * 校验编辑视频请求携带的分 P 列表，每项必须有标题，并通过素材 ID 或历史链接标识。
 * @param videoPart 编辑视频请求的分 P 列表
 * @returns 分 P 列表是否合法？
 */
const checkEditVideoPartList = (videoPart: unknown): videoPart is EditVideoPartDto[] => {
	if (!Array.isArray(videoPart) || videoPart.length === 0) {
		return false
	}
	return videoPart.every(item => {
		if (typeof item !== 'object' || item === null || typeof item.videoPartTitle !== 'string' || !item.videoPartTitle.trim()) {
			return false
		}
		if (item.partId !== undefined && (typeof item.partId !== 'string' || !/^[a-f0-9]{24}$/.test(item.partId))) {
			return false
		}
		if (item.assetId !== undefined) {
			return typeof item.assetId === 'string' && /^[a-f0-9]{32}$/.test(item.assetId) && item.link === undefined
		}
		return item.link === undefined ? Boolean(item.partId) : typeof item.link === 'string' && Boolean(item.link.trim())
	})
}

/**
 * 检查编辑视频信息的请求载荷
 * @param editVideoRequest 编辑视频信息的请求载荷
 * @returns 检查结果，合法返回 true
 */
const checkEditVideoRequest = (editVideoRequest: EditVideoRequestDto) => {
	const VIDEO_CATEGORY = ['anime', 'music', 'otomad', 'tech', 'design', 'game', 'misc']
	return (
		Number.isSafeInteger(editVideoRequest.videoId) && editVideoRequest.videoId > 0
		&& Number.isSafeInteger(editVideoRequest.reviewVersion) && editVideoRequest.reviewVersion > 0
		&& typeof editVideoRequest.requestId === 'string'
		&& typeof editVideoRequest.title === 'string' && !!editVideoRequest.title.trim()
		&& typeof editVideoRequest.image === 'string' && !!editVideoRequest.image.trim()
		&& VIDEO_CATEGORY.includes(editVideoRequest.videoCategory)
		&& typeof editVideoRequest.copyright === 'string' && !!editVideoRequest.copyright.trim()
		&& [editVideoRequest.description, editVideoRequest.originalAuthor, editVideoRequest.originalLink].every(value => value === undefined || typeof value === 'string')
		&& typeof editVideoRequest.pushToFeed === 'boolean'
		&& typeof editVideoRequest.ensureOriginal === 'boolean'
		&& Array.isArray(editVideoRequest.videoTagList)
		&& editVideoRequest.videoTagList.every(tag => tag && Number.isSafeInteger(tag.tagId) && Array.isArray(tag.tagNameList)
			&& tag.tagNameList.every(group => group && typeof group.lang === 'string' && Array.isArray(group.tagName)
				&& group.tagName.every(name => name && typeof name.name === 'string' && typeof name.isDefault === 'boolean')))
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
 * 检查视频发布者根据 kvid 获取视频详细信息的请求载荷
 * @param uploaderGetVideoByKvidRequest 视频发布者根据 kvid 获取视频详细信息的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkUploaderGetVideoByKvidRequest = (uploaderGetVideoByKvidRequest: UploaderGetVideoByKvidRequestDto) => {
	return (uploaderGetVideoByKvidRequest.videoId !== null && uploaderGetVideoByKvidRequest.videoId !== undefined)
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
	return searchVideoByKeywordRequest.keyword.length > 0 && searchVideoByKeywordRequest.keyword.length <= 200
}

/**
 * 检查根据视频 TAG ID 搜索视频的请求载荷
 * @param searchVideoByVideoTagIdRequest 根据视频 TAG ID 搜索视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkSearchVideoByVideoTagIdRequest = (searchVideoByVideoTagIdRequest: SearchVideoByVideoTagIdRequestDto): boolean => {
	return (searchVideoByVideoTagIdRequest && searchVideoByVideoTagIdRequest.tagId && searchVideoByVideoTagIdRequest.tagId.length > 0)
}
