import { Client } from '@elastic/elasticsearch'
import { ClientSession, InferSchemaType, PipelineStage } from 'mongoose'
import { createCloudflareImageUploadSignedUrl } from '../cloudflare/index.js'
import { abortAndEndSession, commitAndEndSession, createAndStartSession } from '../common/MongoDBSessionTool.js'
import { isEmptyObject } from '../common/ObjectTool.js'
import { generateSecureRandomString } from '../common/RandomTool.js'
import { CreateOrUpdateBrowsingHistoryRequestDto } from '../controller/BrowsingHistoryControllerDto.js'
import { ApprovePendingReviewVideoRequestDto, ApprovePendingReviewVideoResponseDto, CheckVideoBlockedByKvidResponseDto, CheckVideoExistRequestDto, CheckVideoExistResponseDto, DeleteVideoRequestDto, DeleteVideoResponseDto, EditVideoPartDto, EditVideoRequestDto, EditVideoResponseDto, GetSelfVideosResponseDto, GetVideoByKvidRequestDto, GetVideoByKvidResponseDto, GetVideoByUidRequestDto, GetVideoByUidResponseDto, GetVideoCoverUploadSignedUrlResponseDto, GetVideoFileTusEndpointRequestDto, PendingReviewVideoResponseDto, SearchVideoByKeywordRequestDto, SearchVideoByKeywordResponseDto, SearchVideoByVideoTagIdRequestDto, SearchVideoByVideoTagIdResponseDto, ThumbVideoResponseDto, UploaderGetVideoByKvidRequestDto, UploaderGetVideoByKvidResponseDto, UploadVideoRequestDto, UploadVideoResponseDto } from '../controller/VideoControllerDto.js'
import { DbPoolOptions, deleteOneDataFromMongoDB, findOneAndUpdateData4MongoDB, findOneAndUpdateWithOperators4MongoDB, insertData2MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB, findOneAndPlusByMongodbId, insertIfNotExist, isQueryResultsEmpty } from '../dbPool/DbClusterPool.js'
import { OrderByType, QueryType, SelectType, UpdateType } from '../dbPool/DbClusterPoolTypes.js'
import { UserInfoSchema } from '../dbPool/schema/UserSchema.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { RemovedVideoSchema, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { deleteDataFromElasticsearchCluster, searchDataFromElasticsearchCluster, updateData4ElasticsearchCluster } from '../elasticsearchPool/ElasticsearchClusterPool.js'
import { EsSchema2TsType } from '../elasticsearchPool/ElasticsearchClusterPoolTypes.js'
import { VideoDocument } from '../elasticsearchPool/template/VideoDocument.js'
import { createOrUpdateBrowsingHistoryService } from './BrowsingHistoryService.js'
import { getNextSequenceValueEjectService } from './SequenceValueService.js'
import { checkUserTokenByUuidService, checkUserTokenService, getUserUid, getUserUuid } from './UserService.js'
import { buildBlockListMongooseFilter, checkBlockUserService, checkIsBlockedByOtherUserService } from './BlockService.js'
import { logging } from './loggingService.js'
import { VideoWatchRecordSchema } from '../dbPool/schema/VideoWatchRecordSchema.js'
import { checkUserHasDownvoted, checkUserHasUpvoted, getVideoDownvoteCount, getVideoUpvoteCount } from './VideoVoteService.js'
import { getTodayBeginTimestampAndEndTimestamp } from '../common/DateTool.js'
import { bindVideoAssetsService, getVideoPartLinksService, summarizeCreatorVideoStatusService, validateVideoAssetsService } from './VideoAssetService.js'

/**
 * 上传视频；同一批 COS 视频素材重复投稿时幂等返回已绑定稿件的 KVID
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
		if (!await validateVideoAssetsService(uploadVideoRequest, uuid, uploaderId, session)) {
			return { success: false, message: '投稿失败，请检查素材或重新获取上传凭证' }
		}

		const __VIDEO_SEQUENCE_EJECT__ = [9, 42, 233, 404, 2233, 10388, 10492, 114514] // 生成 KVID 时要跳过的数字
		const videoIdNextSequenceValueResult = await getNextSequenceValueEjectService('video', __VIDEO_SEQUENCE_EJECT__, 1, 1, session)
		const videoId = videoIdNextSequenceValueResult.sequenceValue
		if (videoIdNextSequenceValueResult?.success && videoId !== null && videoId !== undefined) {
			const bindVideoAssetsResult = await bindVideoAssetsService(uploadVideoRequest, uuid, videoId, session)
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
			const videoPart = uploadVideoRequest.videoPart.map(({ id, videoPartTitle, assetId, link }) => ({
				id,
				videoPartTitle,
				...(assetId ? { assetId } : { link }),
				editDateTime: nowDate,
			}))
			const hasAssets = uploadVideoRequest.videoPart.some(part => Boolean(part.assetId))
			const image = hasAssets && uploadVideoRequest.image === 'default' ? process.env.VIDEO_DEFAULT_COVER || '' : uploadVideoRequest.image
			const coverAssetId = hasAssets ? uploadVideoRequest.image.match(/\/covers\/([a-f0-9]{32})\.jpg$/)?.[1] : undefined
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
				pendingReview: true,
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
 * 编辑视频信息。请求携带分 P 列表时按期望顺序重排、重命名、删除并追加分 P，新增分 P 必须为 COS 素材且转为待审核状态，其余分 P 保持公开。
 * @param editVideoRequest 编辑视频信息的请求载荷
 * @param uploaderUuid 视频发布者 UUID
 * @param uploaderToken 视频发布者 token
 * @param esClient Elasticsearch 客户端连接
 * @returns 编辑视频信息的请求响应
 */
export const editVideoService = async (editVideoRequest: EditVideoRequestDto, uploaderUuid: string, uploaderToken: string, esClient?: Client): Promise<EditVideoResponseDto> => {
	let session: ClientSession | undefined
	try {
		if (!checkEditVideoRequest(editVideoRequest) || !esClient || isEmptyObject(esClient)) {
			logging('ERROR', '编辑视频信息失败，参数不合法或 Elasticsearch 客户端未连接', undefined, { editVideoRequest })
			return { success: false, message: '编辑视频信息失败，参数不合法或搜索引擎客户端未连接' }
		}
		if (!(await checkUserTokenByUuidService(uploaderUuid, uploaderToken)).success) {
			logging('ERROR', '编辑视频信息失败，用户校验未通过', undefined, { videoId: editVideoRequest.videoId, uploaderUuid })
			return { success: false, message: '编辑视频信息失败，用户校验未通过' }
		}
		if (editVideoRequest.videoPart !== undefined && !checkEditVideoPartList(editVideoRequest.videoPart)) {
			logging('ERROR', '编辑视频信息失败，分 P 参数不合法', undefined, { videoId: editVideoRequest.videoId, uploaderUuid })
			return { success: false, message: '编辑视频信息失败，分 P 参数不合法' }
		}

		const nowDate = new Date().getTime()
		const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof videoSchemaInstance>
		const where: QueryType<Video> = {
			videoId: editVideoRequest.videoId,
			uploaderUUID: uploaderUuid,
		}
		const videoTagList = editVideoRequest.videoTagList.map(tag => ({ ...tag, editDateTime: nowDate }))
		const mediaOrigin = typeof process !== 'undefined' ? process.env.VIDEO_MEDIA_ORIGIN : undefined
		const defaultCover = typeof process !== 'undefined' ? process.env.VIDEO_DEFAULT_COVER : undefined
		const cosCoverMatch = mediaOrigin && editVideoRequest.image.startsWith(`${new URL(mediaOrigin).origin}/covers/`)
			? editVideoRequest.image.match(/\/covers\/([a-f0-9]{32})\.jpg$/)
			: undefined
		const resolvedImage = editVideoRequest.image === 'default' && defaultCover
			? defaultCover
			: editVideoRequest.image
		const updateData: UpdateType<Video> = {
			title: editVideoRequest.title,
			image: resolvedImage,
			...(editVideoRequest.image === 'default' && defaultCover ? { coverAssetId: '' } : {}),
			...(cosCoverMatch ? { coverAssetId: cosCoverMatch[1] } : {}),
			description: editVideoRequest.description,
			videoCategory: editVideoRequest.videoCategory,
			copyright: editVideoRequest.copyright,
			originalAuthor: editVideoRequest.originalAuthor,
			originalLink: editVideoRequest.originalLink,
			pushToFeed: editVideoRequest.pushToFeed,
			ensureOriginal: editVideoRequest.ensureOriginal,
			videoTagList: videoTagList as Video['videoTagList'],
			editDateTime: nowDate,
		}

		session = await createAndStartSession()
		if (cosCoverMatch) {
			type Asset = InferSchemaType<typeof VideoAssetSchema.schemaInstance>
			const cover = await selectDataFromMongoDB<Asset>(
				{ assetId: cosCoverMatch[1], kind: 'cover', ownerUUID: uploaderUuid },
				{ assetId: 1 },
				VideoAssetSchema.schemaInstance,
				VideoAssetSchema.collectionName,
				{ session },
			)
			if (!cover.success || cover.result?.length !== 1) {
				return { success: false, message: '编辑视频信息失败，封面素材无效或无权使用' }
			}
		}

		let partsOptimisticLock = false
		if (editVideoRequest.videoPart) {
			// 在事务内读取当前稿件，匹配既有分 P 后计算新增、保留与删除的分 P。
			const currentVideoResult = await selectDataFromMongoDB<Video>(
				{ videoId: editVideoRequest.videoId, uploaderUUID: uploaderUuid },
				{ videoPart: 1, pendingReview: 1, editDateTime: 1, duration: 1 },
				videoSchemaInstance,
				videoCollectionName,
				{ session },
			)
			const currentVideo = currentVideoResult.result?.[0]
			if (!currentVideoResult.success || !currentVideo) {
				return { success: false, message: '编辑视频信息失败，未找到视频或无权编辑' }
			}
			const currentParts = currentVideo.videoPart ?? []
			const requestedParts = editVideoRequest.videoPart

			const identifiers = new Set<string>()
			for (const item of requestedParts) {
				const identifier = item.assetId ? `asset:${item.assetId}` : `link:${item.link}`
				if (identifiers.has(identifier)) {
					return { success: false, message: '编辑视频信息失败，分 P 重复' }
				}
				identifiers.add(identifier)
			}

			type CurrentPart = Video['videoPart'][number]
			type MatchedPart = { item: EditVideoPartDto; existing?: CurrentPart }
			const matchedParts: MatchedPart[] = []
			const usedPartIndexes = new Set<number>()
			for (const item of requestedParts) {
				const foundIndex = currentParts.findIndex((part, partIndex) =>
					!usedPartIndexes.has(partIndex) && (item.assetId ? part.assetId === item.assetId : !part.assetId && part.link === item.link),
				)
				if (foundIndex === -1) {
					if (!item.assetId) {
						return { success: false, message: '编辑视频信息失败，新增分 P 必须使用 COS 素材' }
					}
					matchedParts.push({ item })
				} else {
					usedPartIndexes.add(foundIndex)
					matchedParts.push({ item, existing: currentParts[foundIndex] })
				}
			}
			const removedParts = currentParts.filter((_, partIndex) => !usedPartIndexes.has(partIndex))
			const newParts = matchedParts.filter(matched => !matched.existing)

			// 新增分 P 的素材绑定到当前稿件；重试时素材已绑定本稿件（existingVideoId 等于当前 videoId）视为成功。
			if (newParts.length) {
				const bindResult = await bindVideoAssetsService(
					{ videoPart: newParts.map((matched, index) => ({ id: index, videoPartTitle: matched.item.videoPartTitle.trim(), assetId: matched.item.assetId })) },
					uploaderUuid,
					editVideoRequest.videoId,
					session,
				)
				if (bindResult.bound === false && bindResult.existingVideoId !== editVideoRequest.videoId) {
					logging('ERROR', '编辑视频失败，新增分 P 素材无效或已被其他稿件使用', undefined, { videoId: editVideoRequest.videoId, uploaderUuid })
					return { success: false, message: '编辑视频失败，新增分 P 素材无效或已被其他稿件使用' }
				}
			}

			// 释放被删除分 P 的素材绑定；素材已经未绑定本稿件时目标状态已达成，无需失败。
			type Asset = InferSchemaType<typeof VideoAssetSchema.schemaInstance>
			for (const removedPart of removedParts) {
				if (!removedPart.assetId) {
					continue
				}
				await findOneAndUpdateWithOperators4MongoDB<Asset>(
					{ assetId: removedPart.assetId, ownerUUID: uploaderUuid, kind: 'video', boundVideoId: editVideoRequest.videoId },
					{ $unset: { boundVideoId: '' } },
					VideoAssetSchema.schemaInstance,
					VideoAssetSchema.collectionName,
					{ session, preserveError: true },
				)
			}

			const nextParts = matchedParts.map((matched, index) => {
				const videoPartTitle = matched.item.videoPartTitle.trim()
				if (matched.existing) {
					const moved = currentParts.indexOf(matched.existing) !== index
					const renamed = matched.existing.videoPartTitle !== videoPartTitle
					return {
						id: index,
						videoPartTitle,
						...(matched.existing.link ? { link: matched.existing.link } : {}),
						...(matched.existing.assetId ? { assetId: matched.existing.assetId } : {}),
						...(matched.existing.pendingReview === true ? { pendingReview: true } : {}),
						editDateTime: moved || renamed ? nowDate : matched.existing.editDateTime,
					}
				}
				return {
					id: index,
					videoPartTitle,
					assetId: matched.item.assetId,
					pendingReview: true,
					editDateTime: nowDate,
				}
			}) as Video['videoPart']

			// 已发布稿件至少保留一个已过审分 P，避免编辑后整个稿件失去公开内容。
			const videoPublished = currentVideo.pendingReview !== true
			if (videoPublished && !nextParts.some(part => part.pendingReview !== true)) {
				return { success: false, message: '已发布稿件至少需要保留一个已过审分 P' }
			}

			// 已发布稿件删除分 P 后，若剩余已过审分 P 全部为 COS 素材则按实测时长重算总时长，否则保留原时长。
			if (videoPublished && removedParts.length > 0) {
				const approvedParts = nextParts.filter(part => part.pendingReview !== true)
				if (approvedParts.length > 0 && approvedParts.every(part => part.assetId)) {
					const durationIds = approvedParts.map(part => part.assetId).filter((assetId): assetId is string => Boolean(assetId))
					const assetDurations = await selectDataFromMongoDB<Asset>(
						{ assetId: { $in: durationIds }, ownerUUID: uploaderUuid, kind: 'video' },
						{ assetId: 1, durationMs: 1 },
						VideoAssetSchema.schemaInstance,
						VideoAssetSchema.collectionName,
						{ session },
					)
					if (assetDurations.success && assetDurations.result) {
						const durations = new Map(assetDurations.result.map(asset => [asset.assetId, asset.durationMs]))
						updateData.duration = durationIds.reduce((total, assetId) => total + (durations.get(assetId) ?? 0), 0)
					}
				}
			}

			updateData.videoPart = nextParts
			where.editDateTime = currentVideo.editDateTime // 乐观锁：编辑期间稿件被审核或其他修改改变时必须失败重试。
			partsOptimisticLock = true
		}

		const updateVideoResult = await findOneAndUpdateData4MongoDB<Video>(where, updateData, videoSchemaInstance, videoCollectionName, { session }, false)
		if (!updateVideoResult.success || !updateVideoResult.result) {
			const errorMessage = partsOptimisticLock ? '编辑视频信息失败，稿件已被修改，请刷新后重试' : '编辑视频信息失败，未找到视频或无权编辑'
			logging('ERROR', errorMessage, undefined, { videoId: editVideoRequest.videoId, uploaderUuid })
			return { success: false, message: errorMessage }
		}

		// 待审核视频尚未写入搜索引擎索引，仅在已过审时同步更新 Elasticsearch。
		if (updateVideoResult.result.pendingReview !== true) {
			const { indexName: esIndexName, schema: videoEsSchema } = VideoDocument
			const videoEsData: EsSchema2TsType<typeof videoEsSchema> = {
				title: editVideoRequest.title,
				description: editVideoRequest.description,
				kvid: editVideoRequest.videoId,
				videoCategory: editVideoRequest.videoCategory,
				videoTagList,
			}
			const updateElasticsearchResult = await updateData4ElasticsearchCluster(esClient, esIndexName, videoEsSchema, { kvid: editVideoRequest.videoId }, videoEsData, true)

			if (!updateElasticsearchResult.success) {
				const errorMessage = '编辑视频信息失败，搜索引擎更新失败'
				logging('ERROR', errorMessage, undefined, { videoId: editVideoRequest.videoId })
				return { success: false, videoId: editVideoRequest.videoId, message: errorMessage }
			}
		}

		await commitAndEndSession(session)
		session = undefined
		return { success: true, videoId: editVideoRequest.videoId, message: '编辑视频信息成功' }
	} catch (error) {
		logging('ERROR', '编辑视频信息失败', error, { editVideoRequest, uploaderUuid })
		return { success: false, message: '编辑视频信息失败' }
	} finally {
		if (session) {
			try {
				await abortAndEndSession(session)
			} catch (error) {
				logging('ERROR', '编辑视频后清理事务失败', error, { videoId: editVideoRequest.videoId })
			}
		}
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
			// { $match: { pendingReview: false } },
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
 * @param getVideoByKvidRequest 根据视频 ID (KVID) 检查视频是否存在的请求载荷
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
			const result = await selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline)
			const video = result.result?.[0] as GetVideoByKvidResponseDto['video']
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

			return {
				success: true,
				message: '视频页 - 获取视频成功',
				video: { ...video, videoPart: await getVideoPartLinksService(video.videoPart.filter(part => (part as { pendingReview?: boolean }).pendingReview !== true)) }, // 待审核的新增分 P 不对公众展示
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
			const result = await selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, getThumbVideoPipeline)
			const video = result.result?.[0] as (UploaderGetVideoByKvidResponseDto['video'])
			if (!result.success || !video) {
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

			const uploaderSourceParts = video.videoPart
			const uploaderLinkedParts = await getVideoPartLinksService(uploaderSourceParts)
			return {
				success: true,
				message: '视频页 - 获取视频成功',
				video: {
					...video,
					videoPart: uploaderLinkedParts.map((part, index) => ({
						...part,
						...(uploaderSourceParts[index]?.assetId ? { assetId: uploaderSourceParts[index].assetId } : {}),
						...(uploaderSourceParts[index]?.pendingReview === true ? { pendingReview: true } : {}),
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

		const orderBy: OrderByType<Video> = {
			editDateTime: -1,
		}
		try {
			const result = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName, undefined, orderBy)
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
 * 根据关键字在 Elasticsearch 中搜索视频
 * @param searchVideoByKeywordRequest 请求参数，搜索的关键字
 * @param client Elasticsearch 连接客户端
 * @returns 搜索视频的请求结果
 */
export const searchVideoByKeywordService = async (searchVideoByKeywordRequest: SearchVideoByKeywordRequestDto, client: Client | undefined): Promise<SearchVideoByKeywordResponseDto> => {
	try {
		if (checkSearchVideoByKeywordRequest(searchVideoByKeywordRequest) && client && !isEmptyObject(client)) {
			const { indexName: esIndexName, schema: videoEsSchema } = VideoDocument
			const esQuery = {
				query_string: {
					query: searchVideoByKeywordRequest.keyword,
				},
			}

			try {
				const esSearchResult = await searchDataFromElasticsearchCluster(client, esIndexName, videoEsSchema, esQuery)
				if (esSearchResult.success) {
					const videoResult = [...new Map((esSearchResult.result ?? []).map(video => [video.kvid, video])).values()]
					if (videoResult && videoResult?.length > 0) {
						try {
							const candidates = await Promise.all(videoResult.map(async video => {
								const esVideoId = video.kvid
								const uploadVideoRequest: GetVideoByKvidRequestDto = {
									videoId: esVideoId,
								}
								const result = await getVideoByKvidService(uploadVideoRequest)
								const videoResult = result?.video
								if (result.success && videoResult && !isEmptyObject(videoResult)) {
									return {
										videoId: videoResult.videoId,
										title: videoResult.title,
										image: videoResult.image,
										uploadDate: videoResult.uploadDate,
										watchedCount: videoResult.watchedCount,
										uploader: videoResult.uploaderInfo?.username,
										uploaderId: videoResult.uploaderId,
										duration: videoResult.duration,
										description: videoResult.description,
									}
								}
								return undefined
							}))
							const videos: SearchVideoByKeywordResponseDto['videos'] = candidates.filter(video => video !== undefined)
							const videosCount = videos.length
							if (videos && videosCount !== undefined && videosCount !== null && videosCount > 0) {
								return { success: true, message: '使用关键字搜索视频成功', videosCount, videos }
							} else {
								return { success: true, message: '使用关键字搜索视频成功，但没有已公开的视频', videosCount: 0, videos: [] }
							}
						} catch (_error) {
							logging('ERROR', '使用关键字搜索视频失败，在 Es 中搜索成功，但在 MongoDB 中搜索出现异常')
							return { success: false, message: '使用关键字搜索视频失败，搜索到视频了，但是视频数据获取异常', videosCount: 0, videos: [] }
						}
					} else {
						return { success: true, message: '使用关键字搜索视频成功，但搜索结果为空', videosCount: 0, videos: [] }
					}
				} else {
					logging('ERROR', '使用关键字搜索视频失败，在 Es 中搜索失败')
					return { success: false, message: '使用关键字搜索视频失败，搜索失败', videosCount: 0, videos: [] }
				}
			} catch (error) {
				logging('ERROR', '使用关键字搜索视频失败，在 Es 中搜索数据出现异常', error)
				return { success: false, message: '使用关键字搜索视频失败，搜索数据时出现异常', videosCount: 0, videos: [] }
			}
		} else {
			logging('ERROR', '使用关键字搜索视频失败，检索关键字或 Es 连接客户端为空')
			return { success: false, message: '使用关键字搜索视频失败，必要参数为空', videosCount: 0, videos: [] }
		}
	} catch (error) {
		logging('ERROR', '使用关键字搜索视频失败，未知原因：', error)
		return { success: false, message: '使用关键字搜索视频失败，未知原因', videosCount: 0, videos: [] }
	}
}

/**
 * 获取视频文件 TUS 上传端点
 * @param uid 用户 UID
 * @param token 用户 token
 * @param getVideoFileTusEndpointRequest 获取视频文件 TUS 上传端点的请求载荷
 * @returns 获取视频文件 TUS 上传端点地址
 */
export const getVideoFileTusEndpointService = async (uid: number, token: string, getVideoFileTusEndpointRequest: GetVideoFileTusEndpointRequestDto): Promise<string | undefined> => {
	try {
		if ((await checkUserTokenService(uid, token)).success) {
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
			logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, 用户校验未通过', undefined, { uid })
			return undefined
		}
	} catch (error) {
		logging('ERROR', '无法创建 Cloudflare Stream TUS Endpoint, 未知错误：', error)
		return undefined
	}
}

/**
 * 获取用于上传视频封面图的预签名 URL
 * @param uid 用户 UID
 * @param token 用户 token
 * @returns GetVideoCoverUploadSignedUrlResponseDto 获取用于上传视频封面图的预签名 URL 响应结果
 */
export const getVideoCoverUploadSignedUrlService = async (uid: number, token: string): Promise<GetVideoCoverUploadSignedUrlResponseDto> => {
	try {
		if ((await checkUserTokenService(uid, token)).success) {
			const now = new Date().getTime()
			const fileName = `video-cover-${uid}-${generateSecureRandomString(32)}-${now}`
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
	try {
		if (checkSearchVideoByVideoTagIdRequest(searchVideoByVideoTagIdRequest)) {
			const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
			const { collectionName: userInfoCollectionName, schemaInstance: _userInfoSchemaInstancee } = UserInfoSchema
			type Video = InferSchemaType<typeof videoSchemaInstance>
			type UserInfo = InferSchemaType<typeof _userInfoSchemaInstancee>
			const where: QueryType<Video> = {
				pendingReview: false,
				videoTagList: {
					$all: searchVideoByVideoTagIdRequest.tagId.map(tagId => ({ $elemMatch: { tagId } })),
				},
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
				videoCategory: 1,
				copyright: 1,
				videoTagList: 1,
			}
			const uploaderInfoKey = 'uploaderInfo'
			// TODO
			// DELETE ME: 对于关联查询，不再使用虚拟属性，而是使用 pipeline
			const option: DbPoolOptions<Video, UserInfo> = {
				virtual: {
					name: uploaderInfoKey, // 虚拟属性名
					options: {
						ref: userInfoCollectionName, // 关联的子模型，注意结尾要加s
						localField: 'uploaderId', // 父模型中用于关联的字段
						foreignField: 'uid', // 子模型中用于关联的字段
						justOne: true, // 如果为 true 则只一条数据关联一个文档（即使有很多符合条件的）
					},
				},
				populate: uploaderInfoKey,
			}
			try {
				const result = await selectDataFromMongoDB<Video, UserInfo>(where, select, videoSchemaInstance, videoCollectionName, option)
				const videoResult = result.result
				if (result.success && videoResult) {
					const videoList = videoResult.map(video => {
						const uploaderInfo = uploaderInfoKey in video && video?.[uploaderInfoKey] as UserInfo
						if (uploaderInfo) { // 如果获取到的话，就将视频上传者信息附加到请求响应中
							const uid = uploaderInfo.uid
							const username = uploaderInfo.username
							const userNickname = uploaderInfo.userNickname
							const avatar = uploaderInfo.avatar
							const userBannerImage = uploaderInfo.userBannerImage
							const signature = uploaderInfo.signature
							video.uploaderInfo = { uid, username, userNickname, avatar, userBannerImage, signature }
						}
						return { ...video, uploaderInfo } as SearchVideoByVideoTagIdResponseDto['videos'][number]
					})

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
 * 删除一个视频
 * @param deleteVideoRequest 删除一个视频的请求载荷
 * @param adminUid 管理员 UID
 * @param adminToken 管理员 token
 * @param esClient Elasticsearch 客户端连接
 * @returns 删除一个视频的请求响应
 */
export const deleteVideoByKvidService = async (deleteVideoRequest: DeleteVideoRequestDto, adminUid: number, adminToken: string, esClient: Client): Promise<DeleteVideoResponseDto> => {
	try {
		if (!checkDeleteVideoRequest(deleteVideoRequest) || !esClient || isEmptyObject(esClient)) {
			logging('ERROR', '删除一个视频失败，参数不合法')
			return { success: false, message: '删除一个视频失败，参数不合法' }
		}
		if (!(await checkUserTokenService(adminUid, adminToken)).success) {
			return { success: false, message: '删除一个视频失败，用户校验未通过' }
		}
		const adminUuid = await getUserUuid(adminUid)
		if (!adminUuid) {
			return { success: false, message: '删除一个视频失败，管理员不存在' }
		}
		// 管理员权限继续由 deleteVideoByKvidController 的 RBAC 检查保证。
		return await archiveAndDeleteVideo(deleteVideoRequest.videoId, adminUid, adminUuid, esClient, false)
	} catch (error) {
		logging('ERROR', '删除一个视频时出错，未知错误：', error)
		return { success: false, message: '删除一个视频时出错，未知错误' }
	}
}

/**
 * 删除当前登录用户自己上传的视频，不接受客户端提供的上传者身份。
 * @param deleteVideoRequest 要删除的视频
 * @param uploaderUuid 当前登录用户 UUID
 * @param uploaderToken 当前登录用户 token
 * @param esClient Elasticsearch 客户端
 * @returns 删除结果
 */
export const deleteSelfVideoService = async (deleteVideoRequest: DeleteVideoRequestDto, uploaderUuid: string, uploaderToken: string, esClient: Client): Promise<DeleteVideoResponseDto> => {
	try {
		if (!checkDeleteVideoRequest(deleteVideoRequest) || !esClient || isEmptyObject(esClient)) {
			return { success: false, message: '删除视频失败，参数不合法或搜索引擎未连接' }
		}
		if (!uploaderUuid || !uploaderToken || !(await checkUserTokenByUuidService(uploaderUuid, uploaderToken)).success) {
			return { success: false, message: '删除视频失败，用户校验未通过' }
		}
		const uploaderUid = await getUserUid(uploaderUuid)
		if (!Number.isSafeInteger(uploaderUid) || uploaderUid < 0) {
			return { success: false, message: '删除视频失败，用户不存在' }
		}
		return await archiveAndDeleteVideo(deleteVideoRequest.videoId, uploaderUid, uploaderUuid, esClient, true)
	} catch (error) {
		logging('ERROR', '删除自己的视频失败', error, { videoId: deleteVideoRequest.videoId })
		return { success: false, message: '删除视频失败' }
	}
}

/**
 * 在同一事务中读取完整原始记录、归档并删除；作者入口的读写都限定上传者。
 * 不复用公开详情接口，避免展示字段裁剪造成归档缺失 UUID、来源等内部数据。
 */
const archiveAndDeleteVideo = async (videoId: number, operatorUid: number, operatorUuid: string, esClient: Client, ownerOnly: boolean): Promise<DeleteVideoResponseDto> => {
	let session: ClientSession | undefined
	try {
		const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof videoSchemaInstance>
		const where: QueryType<Video> = {
			videoId,
			...(ownerOnly ? { uploaderUUID: operatorUuid } : {}),
		}
		const { collectionName: removedCollectionName, schemaInstance: removedSchemaInstance } = RemovedVideoSchema
		type RemovedVideo = InferSchemaType<typeof removedSchemaInstance>

		session = await createAndStartSession()
		const options = { session }
		const videoResult = await selectDataFromMongoDB<Video>(where, {}, videoSchemaInstance, videoCollectionName, options)
		if (!videoResult.success || videoResult.result?.length !== 1) {
			return { success: false, message: '删除视频失败，未找到视频或无权删除' }
		}
		const removedVideoData: RemovedVideo = {
			...videoResult.result[0],
			pendingReview: false,
			_operatorUUID_: operatorUuid,
			_operatorUid_: operatorUid,
			editDateTime: Date.now(),
		}
		const archiveResult = await insertData2MongoDB<RemovedVideo>(removedVideoData, removedSchemaInstance, removedCollectionName, options)
		if (!archiveResult.success) {
			return { success: false, message: '删除视频失败，保存副本失败' }
		}
		const deleteResult = await deleteOneDataFromMongoDB<Video>(where, videoSchemaInstance, videoCollectionName, options)
		if (!deleteResult.success || deleteResult.result?.deletedCount !== 1) {
			return { success: false, message: '删除视频失败，视频未被删除' }
		}
		const searchDeleted = await deleteDataFromElasticsearchCluster(esClient, VideoDocument.indexName, { kvid: videoId })
		if (!searchDeleted) {
			return { success: false, message: '删除视频失败，搜索引擎更新失败' }
		}
		await commitAndEndSession(session)
		return { success: true, message: '删除视频成功' }
	} catch (error) {
		logging('ERROR', '归档并删除视频失败', error, { videoId, operatorUid })
		return { success: false, message: '删除视频失败' }
	} finally {
		if (session) {
			try {
				await abortAndEndSession(session)
			} catch (error) {
				logging('ERROR', '删除视频后清理事务失败', error, { videoId })
			}
		}
	}
}


/**
 * 获取当前登录创作者名下全部稿件及其转码/审核状态
 * @param uuid 当前登录用户的私有 UUID
 * @param token 当前登录用户的会话凭证
 * @returns 创作者稿件状态列表
 */
export const getSelfVideosService = async (uuid?: string, token?: string): Promise<GetSelfVideosResponseDto> => {
	try {
		if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
			return { success: false, message: '请先登录', videosCount: 0, videos: [] }
		}

		const { collectionName, schemaInstance } = VideoSchema
		type Video = InferSchemaType<typeof schemaInstance>
		const where: QueryType<Video> = { uploaderUUID: uuid }
		const select: SelectType<Video> = {
			_id: 0,
			videoId: 1,
			title: 1,
			image: 1,
			uploadDate: 1,
			watchedCount: 1,
			uploaderId: 1,
			duration: 1,
			description: 1,
			pendingReview: 1,
			videoPart: 1,
			coverAssetId: 1,
		}
		const orderBy: OrderByType<Video> = { uploadDate: -1 }
		const result = await selectDataFromMongoDB<Video>(where, select, schemaInstance, collectionName, { readPreference: 'primary' }, orderBy)
		if (!result.success || !result.result) {
			logging('ERROR', '获取我的投稿列表失败', result.error instanceof Error ? result.error : undefined, { message: result.message })
			return { success: false, message: '获取我的投稿列表失败', videosCount: 0, videos: [] }
		}

		const statuses = await summarizeCreatorVideoStatusService(result.result, uuid)
		const videos = result.result.map((video, index) => ({
			videoId: video.videoId,
			title: video.title,
			image: video.image,
			uploadDate: video.uploadDate,
			watchedCount: video.watchedCount,
			uploaderId: video.uploaderId,
			duration: video.duration,
			description: video.description,
			pendingReview: video.pendingReview,
			...statuses[index],
		}))

		return {
			success: true,
			message: '获取我的投稿列表成功',
			videosCount: videos.length,
			videos,
		}
	} catch (error) {
		logging('ERROR', '获取我的投稿列表失败：', error)
		return { success: false, message: '获取我的投稿列表失败', videosCount: 0, videos: [] }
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

		const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
		const { collectionName: userInfoCollectionName, schemaInstance: _userInfoSchemaInstancee } = UserInfoSchema
		type Video = InferSchemaType<typeof videoSchemaInstance>
		type UserInfo = InferSchemaType<typeof _userInfoSchemaInstancee>
		const where: QueryType<Video> = { $or: [{ pendingReview: true }, { 'videoPart.pendingReview': true }] } as QueryType<Video>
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
			pendingReview: 1,
		}
		const orderBy: OrderByType<Video> = {
			editDateTime: -1,
		}
		const uploaderInfoKey = 'uploaderInfo'
		const option: DbPoolOptions<Video, UserInfo> = {
			virtual: {
				name: uploaderInfoKey, // 虚拟属性名
				options: {
					ref: userInfoCollectionName, // 关联的子模型
					localField: 'uploaderId', // 父模型中用于关联的字段
					foreignField: 'uid', // 子模型中用于关联的字段
					justOne: true, // 如果为 true 则只一条数据关联一个文档（即使有很多符合条件的）
				},
			},
			populate: uploaderInfoKey,
		}
		try {
			const result = await selectDataFromMongoDB<Video, UserInfo>(where, select, videoSchemaInstance, videoCollectionName, option, orderBy)
			const videoResult = result.result
			if (result.success && videoResult) {
				const videosCount = videoResult?.length
				if (videosCount && videosCount > 0) {
					return {
						success: true,
						message: '获取待审核视频成功',
						videosCount,
						videos: await Promise.all(videoResult.map(async video => {
							const uploaderInfo = uploaderInfoKey in video && video?.[uploaderInfoKey] as UserInfo
							const uploader = uploaderInfo ? (uploaderInfo.userNickname ?? uploaderInfo.username) : undefined
							const sourceParts = video.videoPart
							const linkedParts = await getVideoPartLinksService(sourceParts)
							return {
								...video,
								uploader,
								pendingReview: video.pendingReview === true,
								videoPart: linkedParts.map((part, index) => ({
									...part,
									...(sourceParts[index]?.pendingReview === true ? { pendingReview: true } : {}),
								})),
							}
						})),
					}
				} else {
					logging('ERROR', '获取待审核视频列表失败，获取到的视频数组长度小于等于 0')
					return { success: false, message: '获取待审核视频列表失败，视频数量为 0', videosCount: 0, videos: [] }
				}
			} else {
				logging('ERROR', '获取待审核视频列表失败，获取到的视频结果或视频数组为空')
				return { success: false, message: '获取待审核视频列表失败，未获取到视频', videosCount: 0, videos: [] }
			}
		} catch (error) {
			logging('ERROR', '获取待审核视频列表时出错，获取视频时出现异常，查询失败：', error)
			return { success: false, message: '获取待审核视频列表时出错，查询失败', videosCount: 0, videos: [] }
		}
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
 * @param esClient Elasticsearch 客户端连接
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

			const selected = await selectDataFromMongoDB<Video>(updatePendingReviewVideoWhere, {}, videoSchemaInstance, videoCollectionName)
			const video = selected.result?.[0]
			if (!selected.success || !video) { return { success: false, message: '通过待审核视频失败，视频不存在' } }

			const nowDate = new Date().getTime()
			type Asset = InferSchemaType<typeof VideoAssetSchema.schemaInstance>
			const pendingParts = (video.videoPart ?? []).filter(part => part.pendingReview === true)

			if (video.pendingReview === true) {
				if (!esClient) { return { success: false, message: '通过待审核视频失败，搜索服务不可用，请重试' } }

				// 素材基础档一旦就绪即可通过审核并绑定实测时长；高清档位后续异步追加不影响已过审稿件。
				const updatePendingReviewVideoData: UpdateType<Video> = {
					pendingReview: false,
					videoPart: video.videoPart.map(part => {
						const { pendingReview: _pendingReview, ...approvedPart } = part
						return approvedPart
					}) as Video['videoPart'],
					editDateTime: nowDate,
				}
				if (video.videoPart.some(part => Boolean(part.assetId))) {
					const ids = video.videoPart.map(part => part.assetId).filter((id): id is string => Boolean(id))
					const ready = await selectDataFromMongoDB<Asset>(
						{ assetId: { $in: ids }, ownerUUID: video.uploaderUUID, kind: 'video', state: 'ready' },
						{ assetId: 1, durationMs: 1 },
						VideoAssetSchema.schemaInstance,
						VideoAssetSchema.collectionName,
						{ readPreference: 'primary' },
					)
					const durations = new Map((ready.result ?? []).map(asset => [asset.assetId, asset.durationMs]))
					if (!ready.success || ids.some(id => !durations.get(id))) {
						return { success: false, message: '仍有分 P 未转码完成' }
					}
					updatePendingReviewVideoData.duration = ids.reduce((total, id) => total + (durations.get(id) ?? 0), 0)
					if (video.coverAssetId) {
						const cover = await selectDataFromMongoDB<Asset>(
							{ assetId: video.coverAssetId, ownerUUID: video.uploaderUUID, kind: 'cover', state: 'ready' },
							{ assetId: 1 },
							VideoAssetSchema.schemaInstance,
							VideoAssetSchema.collectionName,
							{ readPreference: 'primary' },
						)
						if (!cover?.result?.length) {
							return { success: false, message: '封面尚未就绪' }
						}
					}
				}

				// 先索引，再公开。索引/更新失败时仍可重试；稳定 ID 避免重复创建索引文档。
				// 即使数据库更新失败留下旧索引，公开搜索也会再次检查数据库审核状态。
				const { indexName } = VideoDocument
				const document = {
					title: video.title, description: video.description, kvid: video.videoId,
					videoCategory: video.videoCategory, videoTagList: video.videoTagList,
				}
				await esClient.index({ index: indexName, id: String(videoId), document, refresh: true })
				const updatePendingReviewVideoResult = await findOneAndUpdateData4MongoDB<Video>({ ...updatePendingReviewVideoWhere, editDateTime: video.editDateTime }, updatePendingReviewVideoData, videoSchemaInstance, videoCollectionName, undefined, false)

				if (!updatePendingReviewVideoResult.success || !updatePendingReviewVideoResult.result) {
					logging('ERROR', '通过一个待审核视频失败，更新失败')
					return { success: false, message: '稿件已被修改，请刷新后重试' }
				}

				return { success: true, message: '通过待审核视频成功' }
			}

			if (!pendingParts.length) {
				return { success: false, message: '该视频没有待审核内容' }
			}

			// 已发布稿件仅新增分 P 待审核：全部待审核 COS 分 P 转码完成后清除分 P 审核标记，不改动搜索索引。
			const pendingAssetIds = pendingParts.map(part => part.assetId).filter((id): id is string => Boolean(id))
			const pendingDurations = new Map<string, number | undefined>()
			if (pendingAssetIds.length) {
				const ready = await selectDataFromMongoDB<Asset>(
					{ assetId: { $in: pendingAssetIds }, ownerUUID: video.uploaderUUID, kind: 'video', state: 'ready' },
					{ assetId: 1, durationMs: 1 },
					VideoAssetSchema.schemaInstance,
					VideoAssetSchema.collectionName,
					{ readPreference: 'primary' },
				)
				for (const asset of ready.result ?? []) {
					pendingDurations.set(asset.assetId, asset.durationMs)
				}
				if (!ready.success || pendingAssetIds.some(id => !pendingDurations.has(id))) {
					return { success: false, message: '仍有新增分 P 未转码完成' }
				}
			}

			const approvedParts = video.videoPart.map(part => {
				const { pendingReview: _pendingReview, ...approvedPart } = part
				return approvedPart
			}) as Video['videoPart']
			const updatePendingPartsData: UpdateType<Video> = {
				videoPart: approvedParts,
				editDateTime: nowDate,
			}
			// 全部分 P 都是 COS 素材时按实测时长重算总时长；否则在原时长上累加新增分 P 的实测时长，避免丢失历史分 P 的时长。
			const allAssetIds = approvedParts.map(part => part.assetId).filter((id): id is string => Boolean(id))
			if (approvedParts.length && allAssetIds.length === approvedParts.length) {
				const allReady = await selectDataFromMongoDB<Asset>(
					{ assetId: { $in: allAssetIds }, ownerUUID: video.uploaderUUID, kind: 'video', state: 'ready' },
					{ assetId: 1, durationMs: 1 },
					VideoAssetSchema.schemaInstance,
					VideoAssetSchema.collectionName,
					{ readPreference: 'primary' },
				)
				const allDurations = new Map((allReady.result ?? []).map(asset => [asset.assetId, asset.durationMs]))
				if (allReady.success) {
					updatePendingPartsData.duration = allAssetIds.reduce((total, id) => total + (allDurations.get(id) ?? 0), 0)
				}
			} else {
				updatePendingPartsData.duration = (video.duration ?? 0) + pendingAssetIds.reduce((total, id) => total + (pendingDurations.get(id) ?? 0), 0)
			}

			const updatePendingPartsResult = await findOneAndUpdateData4MongoDB<Video>({ ...updatePendingReviewVideoWhere, editDateTime: video.editDateTime }, updatePendingPartsData, videoSchemaInstance, videoCollectionName, undefined, false)
			if (!updatePendingPartsResult.success || !updatePendingPartsResult.result) {
				logging('ERROR', '通过新增分 P 审核失败，更新失败')
				return { success: false, message: '稿件已被修改，请刷新后重试' }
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
 * 检查上传的视频中的参数是否正确且无疏漏
 * @param uploadVideoRequest 上传视频请求携带的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkUploadVideoRequest = (uploadVideoRequest: UploadVideoRequestDto): boolean => {
	const { videoPart, title, image, duration, videoCategory, copyright, videoTagList, pushToFeed, ensureOriginal } = uploadVideoRequest
	return Array.isArray(videoPart) && videoPart.length > 0 && videoPart.every(part =>
		part && Number.isSafeInteger(part.id) && part.id >= 0 && typeof part.videoPartTitle === 'string' && Boolean(part.videoPartTitle.trim())
		&& (part.link === undefined ? typeof part.assetId === 'string' && /^[a-f0-9]{32}$/.test(part.assetId)
		: part.assetId === undefined && typeof part.link === 'string' && Boolean(part.link.trim())),
	) && new Set(videoPart.map(part => part.id)).size === videoPart.length
		&& typeof title === 'string' && Boolean(title.trim()) && typeof image === 'string' && Boolean(image.trim())
		&& Number.isFinite(duration) && duration > 0 && ['anime', 'music', 'otomad', 'tech', 'design', 'game', 'misc'].includes(videoCategory)
		&& typeof copyright === 'string' && Boolean(copyright) && Array.isArray(videoTagList)
		&& typeof pushToFeed === 'boolean' && typeof ensureOriginal === 'boolean'
}

/**
 * 检查编辑视频信息的请求载荷
 * @param editVideoRequest 编辑视频信息的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
/**
 * 校验编辑视频请求携带的分 P 列表，必须非空且每项标题非空、assetId 与 link 恰居其一。
 * @param videoPart 编辑视频请求的分 P 列表
 * @returns 分 P 列表是否合法？
 */
const checkEditVideoPartList = (videoPart: EditVideoPartDto[]) => {
	if (!Array.isArray(videoPart) || videoPart.length === 0) {
		return false
	}
	return videoPart.every(item => {
		if (!item || typeof item.videoPartTitle !== 'string' || !item.videoPartTitle.trim()) {
			return false
		}
		const hasAssetId = typeof item.assetId === 'string' && /^[a-f0-9]{32}$/.test(item.assetId)
		const hasLink = typeof item.link === 'string' && !!item.link
		return hasAssetId !== hasLink
	})
}

const checkEditVideoRequest = (editVideoRequest: EditVideoRequestDto) => {
	const VIDEO_CATEGORY = ['anime', 'music', 'otomad', 'tech', 'design', 'game', 'misc']
	return (
		editVideoRequest.videoId !== null && editVideoRequest.videoId !== undefined && editVideoRequest.videoId >= 0
		&& !!editVideoRequest.title
		&& !!editVideoRequest.image
		&& VIDEO_CATEGORY.includes(editVideoRequest.videoCategory)
		&& !!editVideoRequest.copyright
		&& editVideoRequest.pushToFeed !== undefined && editVideoRequest.pushToFeed !== null
		&& editVideoRequest.ensureOriginal !== undefined && editVideoRequest.ensureOriginal !== null
		&& Array.isArray(editVideoRequest.videoTagList)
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
	return (!!searchVideoByKeywordRequest.keyword)
}

/**
 * 检查根据视频 TAG ID 搜索视频的请求载荷
 * @param searchVideoByVideoTagIdRequest 根据视频 TAG ID 搜索视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkSearchVideoByVideoTagIdRequest = (searchVideoByVideoTagIdRequest: SearchVideoByVideoTagIdRequestDto): boolean => {
	return (searchVideoByVideoTagIdRequest && searchVideoByVideoTagIdRequest.tagId && searchVideoByVideoTagIdRequest.tagId.length > 0)
}

/**
 * 检查删除一个视频的请求载荷
 * @param deleteVideoRequest 删除一个视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkDeleteVideoRequest = (deleteVideoRequest: DeleteVideoRequestDto): boolean => {
	return (Number.isSafeInteger(deleteVideoRequest?.videoId) && deleteVideoRequest.videoId > 0)
}

/**
 * 检查通过一个待审核视频的请求载荷
 * @param approvePendingReviewVideoRequest 通过一个待审核视频的请求载荷
 * @returns 检查结果，合法返回 true，不合法返回 false
 */
const checkApprovePendingReviewVideoRequest = (approvePendingReviewVideoRequest: ApprovePendingReviewVideoRequestDto) => {
	return (!!approvePendingReviewVideoRequest.videoId && typeof approvePendingReviewVideoRequest.videoId === 'number' && approvePendingReviewVideoRequest.videoId >= 0)
}
