import { completeVideoAssetService, issueVideoAssetUploadService, updateVideoAssetJobService } from '../service/VideoAssetService.js'
import { isPassRbacCheck } from '../service/RbacService.js'
import { checkUserTokenByUuidService } from '../service/UserService.js'
import { approvePendingReviewVideoService, checkVideoExistByKvidService, deleteVideoByKvidService, deleteSelfVideoService, editVideoService, getPendingReviewVideoService, getSelfVideosService, getThumbVideoService, getVideoByKvidService, getVideoByUidRequestService, getVideoCoverUploadSignedUrlService, getVideoFileTusEndpointService, searchVideoByKeywordService, searchVideoByVideoTagIdService, uploadVideoService, uploaderGetVideoByKvidService } from '../service/VideoService.js'
import { parseInteger } from '../common/ValidTool.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'
import { ApprovePendingReviewVideoRequestDto, CheckVideoExistRequestDto, DeleteVideoRequestDto, EditVideoRequestDto, GetVideoByKvidRequestDto, GetVideoByUidRequestDto, GetVideoFileTusEndpointRequestDto, SearchVideoByKeywordRequestDto, SearchVideoByVideoTagIdRequestDto, UploaderGetVideoByKvidRequestDto, UploadVideoRequestDto } from './VideoControllerDto.js'

/**
 * 上传视频
 * @param ctx 包含视频数据和登录凭据的请求上下文
 * @param next 后续中间件
 * @returns 完成权限检查并将上传结果写入响应
 */
export const uploadVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		ctx.body = { success: false, message: '上传视频失败，用户校验未通过' }
		await next()
		return
	}

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = (ctx.request.body ?? {}) as Partial<UploadVideoRequestDto>
	const uploadVideoRequest: UploadVideoRequestDto = {
		title: data.title || '',
		videoPart: data.videoPart || [],
		image: data.image || '',
		uploaderId: data.uploaderId ?? -1,
		duration: data.duration ?? -1,
		description: data.description || '',
		videoCategory: data.videoCategory || '',
		copyright: data.copyright || '',
		originalAuthor: data.originalAuthor,
		originalLink: data.originalLink,
		pushToFeed: data.pushToFeed,
		ensureOriginal: data.ensureOriginal,
		videoTagList: data.videoTagList || [],
		...(Array.isArray(data.videoPart) ? { videoPart: data.videoPart } : {}),
	}
	const uploadVideoResponse = await uploadVideoService(uploadVideoRequest, uuid, token)
	ctx.body = uploadVideoResponse
	await next()
}

/**
 * 编辑视频信息，不允许编辑视频分 P 文件
 * @param ctx context
 * @param next context
 * @returns 编辑视频信息的请求响应
 */
export const editVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	const data = ctx.request.body as Partial<EditVideoRequestDto>
	const editVideoRequest: EditVideoRequestDto = {
		videoId: parseInteger(data.videoId) ?? -1,
		title: data.title || '',
		image: data.image || '',
		description: data.description || '',
		videoCategory: data.videoCategory || '',
		copyright: data.copyright || '',
		originalAuthor: data.originalAuthor,
		originalLink: data.originalLink,
		pushToFeed: data.pushToFeed,
		ensureOriginal: data.ensureOriginal,
		videoTagList: data.videoTagList || [],
	}

	const esClient = ctx.elasticsearchClient
	ctx.body = await editVideoService(editVideoRequest, uuid, token, esClient)
	await next()
}

/**
 * 获取首页要显示的视频
 * // TODO: 现在还只是获取全部视频，未来优化为推荐视频
 * @param ctx context
 * @param next context
 * @returns 获取首页要显示的视频
 */
export const getThumbVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'), -1)
	const uuid = ctx.cookies.get('uuid')
	const userDataBootstrapHint = ctx.cookies.get('user-data-bootstrap-hint')
	const getThumbVideoResponse = await getThumbVideoService(uid, uuid, userDataBootstrapHint)
	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = getThumbVideoResponse
	await next()
}

/**
 * 根据 kvid 获取视频是否存在
 * @param ctx context
 * @param next context
 * @returns 获取视频是否存在
 */
export const checkVideoExistController = async (ctx: koaCtx, next: koaNext) => {
	const videoId = ctx.query.videoId as string
	const CheckVideoExistRequestDto: CheckVideoExistRequestDto = {
		videoId: videoId ? parseInteger(videoId) : -1, // WARN -1 means you can't find any video
	}
	const getVideoByKvidResponse = await checkVideoExistByKvidService(CheckVideoExistRequestDto)
	ctx.body = getVideoByKvidResponse
	await next()
}

/**
 * 根据 kvid 获取视频详细信息
 * @param ctx context
 * @param next context
 * @returns 获取视频信息
 */
export const getVideoByKvidController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const videoId = ctx.query.videoId
	if (typeof videoId !== 'string' || !/^\d+$/.test(videoId) || !Number.isSafeInteger(Number(videoId))) {
		ctx.status = 400
		ctx.body = { success: false, message: '视频 ID 无效', isBlocked: false, isBlockedByOther: false, isHidden: false }
		return
	}
	const getVideoByKvidRequest: GetVideoByKvidRequestDto = {
		videoId: Number(videoId),
	}
	const getVideoByKvidResponse = await getVideoByKvidService(getVideoByKvidRequest, uuid, token)
	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = getVideoByKvidResponse
	await next()
}

/**
 * 获取当前登录创作者名下全部稿件及其转码与审核状态
 * @param ctx 包含登录会话 Cookie 的请求上下文
 * @param next 后续中间件
 * @returns 写入创作者稿件状态列表
 */
export const getSelfVideosController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = await getSelfVideosService(uuid, token)
	await next()
}

/**
 * 视频发布者根据 kvid 获取视频详细信息
 * @param ctx context
 * @param next context
 * @returns 视频信息
 */
export const uploaderGetVideoByKvidController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const videoId = ctx.query.videoId as string
	const uploaderGetVideoByKvidRequest: UploaderGetVideoByKvidRequestDto = {
		videoId: videoId ? parseInteger(videoId) : -1, // WARN -1 means you can't find any video
	}
	const uploaderGetVideoByKvidResponse = await uploaderGetVideoByKvidService(uploaderGetVideoByKvidRequest, uuid, token)
	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = uploaderGetVideoByKvidResponse
	await next()
}

/**
 * 根据 UID 获取该用户上传的视频
 * @param ctx context
 * @param next context
 * @returns 获取到的视频信息
 */
export const getVideoByUidController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const uid = ctx.query.uid as string
	const getVideoByUidRequest: GetVideoByUidRequestDto = {
		uid: uid ? parseInteger(uid) : -1, // WARN -1 means you can't find any video
	}
	const getVideoByKvidResponse = await getVideoByUidRequestService(getVideoByUidRequest, uuid, token)
	ctx.body = getVideoByKvidResponse
	await next()
}

/**
 * 根据关键字搜索视频
 * @param ctx context
 * @param next context
 * @returns 获取到的视频信息
 */
export const searchVideoByKeywordController = async (ctx: koaCtx, next: koaNext) => {
	const keyword = ctx.query.keyword as string
	const searchVideoByKeywordRequest: SearchVideoByKeywordRequestDto = {
		keyword: keyword ?? '', // WARN '' means you can't find any video
	}
	const esClient = ctx.elasticsearchClient
	const searchVideoByKeywordResponse = await searchVideoByKeywordService(searchVideoByKeywordRequest, esClient)
	ctx.body = searchVideoByKeywordResponse
	await next()
}

/**
 * 获取视频文件 TUS 上传端点
 * @param ctx context
 * @param next context
 * @returns 获取到的视频信息
 */
export const getVideoFileTusEndpointController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const getVideoFileTusEndpointRequest: GetVideoFileTusEndpointRequestDto = {
		uploadLength: parseInteger(ctx.get('Upload-Length')),
		uploadMetadata: ctx.get('Upload-Metadata') || '',
	}

	const destination = await getVideoFileTusEndpointService(uid, token, getVideoFileTusEndpointRequest)
	ctx.set({
		'Access-Control-Expose-Headers': 'Location',
		'Access-Control-Allow-Headers': '*',
		'Access-Control-Allow-Origin': '*',
		Location: destination,
	})
	ctx.body = destination ? 'true' : 'false'
	await next()
}


/**
 * 获取用于上传视频封面图的预签名 URL
 * @param ctx context
 * @param next context
 * @returns 用于上传视频封面图的预签名 URL 请求响应
 */
export const getVideoCoverUploadSignedUrlController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')
	ctx.body = await getVideoCoverUploadSignedUrlService(uid, token)
	await next()
}


/**
 * 根据视频 TAG ID 搜索视频数据
 * @param ctx context
 * @param next context
 * @returns 根据视频 TAG ID 搜索视频数据
 */
export const searchVideoByVideoTagIdController = async (ctx: koaCtx, next: koaNext) => {
	const data = ctx.request.body as Partial<SearchVideoByVideoTagIdRequestDto>
	const searchVideoByVideoTagIdRequest: SearchVideoByVideoTagIdRequestDto = {
		tagId: data.tagId ?? [],
	}

	ctx.body = await searchVideoByVideoTagIdService(searchVideoByVideoTagIdRequest)
	await next()
}

/**
 * 根据视频 ID 删除视频
 * @param ctx context
 * @param next context
 * @returns 根据视频 ID 删除视频的请求响应
 */
export const deleteVideoByKvidController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<DeleteVideoRequestDto>
	const deleteVideoRequest: DeleteVideoRequestDto = {
		videoId: data.videoId ?? -1,
	}

	const esClient = ctx.elasticsearchClient
	ctx.body = await deleteVideoByKvidService(deleteVideoRequest, uid, token, esClient)
	await next()
}

/**
 * 删除登录用户自己上传的视频，所有权由服务层查询条件校验。
 * @param ctx context
 * @param next context
 */
export const deleteSelfVideoController = async (ctx: koaCtx, next: koaNext) => {
	const data = ctx.request.body as Partial<DeleteVideoRequestDto>
	ctx.body = await deleteSelfVideoService(
		{ videoId: data?.videoId ?? -1 },
		ctx.cookies.get('uuid'),
		ctx.cookies.get('token'),
		ctx.elasticsearchClient,
	)
	await next()
}

/**
 * 获取待审核视频列表
 * @param ctx context
 * @param next context
 * @returns 获取待审核视频列表的请求响应
 */
export const getPendingReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		ctx.body = { success: false, message: '获取待审核视频列表失败，用户校验失败！', videosCount: 0, videos: [] }
		await next()
		return
	}

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = await getPendingReviewVideoService(uuid, token)
	await next()
}

/**
 * 通过一个待审核视频
 * @param ctx context
 * @param next context
 * @returns 通过一个待审核视频的请求响应
 */
export const approvePendingReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		ctx.body = { success: false, message: '通过一个待审核视频失败，用户校验失败！' }
		await next()
		return
	}

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = (ctx.request.body ?? {}) as Partial<ApprovePendingReviewVideoRequestDto>
	const approvePendingReviewVideoRequest: ApprovePendingReviewVideoRequestDto = {
		videoId: data.videoId ?? -1,
	}

	ctx.body = await approvePendingReviewVideoService(approvePendingReviewVideoRequest, uuid, token, ctx.elasticsearchClient)
	await next()
}

/**
 * 为有投稿权限的用户分配素材上传凭证
 * @param ctx 含会话和素材类型的请求
 * @param next 后续中间件
 * @returns 写入单对象上传凭证
 */
export const issueVideoAssetUploadController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	ctx.set('Cache-Control', 'private, no-store')

	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		ctx.body = { success: false, message: '请先登录' }
		await next()
		return
	}

	if (!await isPassRbacCheck({ uuid, apiPath: '/video/upload' }, ctx)) {
		return
	}

	const body = (ctx.request.body ?? {}) as { kind?: unknown; assetId?: unknown }
	ctx.body = await issueVideoAssetUploadService(uuid, token, body.kind, body.assetId)
	await next()
}

/**
 * 确认 COS 素材版本并加入多容器并行转码队列
 * @param ctx 含素材 ID、COS 版本 ID 和登录会话的请求
 * @param next 后续中间件
 * @returns 写入素材确认结果
 */
export const completeVideoAssetController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	ctx.set('Cache-Control', 'private, no-store')

	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		ctx.body = { success: false, message: '请先登录' }
		await next()
		return
	}

	if (!await isPassRbacCheck({ uuid, apiPath: '/video/upload' }, ctx)) {
		return
	}

	const assetId = ctx.params?.assetId
	const body = (ctx.request.body ?? {}) as { versionId?: unknown }
	ctx.body = await completeVideoAssetService(typeof assetId === 'string' ? assetId : '', body.versionId, uuid, token)
	await next()
}

/**
 * 接收转码函数的分档领取或完成回调
 * @param ctx 含云函数凭证和任务状态的请求
 * @param next 后续中间件
 * @returns 写入领取或处理结果的状态码
 */
export const updateVideoAssetJobController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	ctx.status = await updateVideoAssetJobService(ctx.get('Authorization'), ctx.request.body)
	await next()
}
