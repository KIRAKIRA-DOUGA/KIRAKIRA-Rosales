import { isPassRbacCheck } from '../service/RbacService.js'
import { adminDeleteVideoService, approvePendingReviewVideoService, checkVideoExistByKvidService, deleteSelfVideoService, getPendingReviewVideoService, getThumbVideoService, getVideoByKvidService, getVideoByUidRequestService, getVideoCoverUploadSignedUrlService, getVideoFileTusEndpointService, searchVideoByKeywordService, searchVideoByVideoTagIdService, updateVideoService } from '../service/VideoService.js'
import { parseInteger } from '../common/ValidTool.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'
import { ApprovePendingReviewVideoRequestDto, CheckVideoExistRequestDto, DeleteVideoRequestDto, GetVideoByKvidRequestDto, GetVideoByUidRequestDto, GetVideoFileTusEndpointRequestDto, SearchVideoByKeywordRequestDto, SearchVideoByVideoTagIdRequestDto, UploadVideoRequestDto } from './VideoControllerDto.js'

/**
 * 上传视频
 * @param ctx 包含视频数据和登录凭据的请求上下文
 * @param next 后续中间件
 * @returns 完成权限检查并将上传结果写入响应
 */
export const updateVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<UploadVideoRequestDto>
	const uploadVideoRequest: UploadVideoRequestDto = {
		title: data.title || '',
		videoPart: data.videoPart || [],
		image: data.image || '',
		duration: data.duration ?? -1,
		description: data.description || '',
		videoCategory: data.videoCategory || '',
		copyright: data.copyright || '',
		originalAuthor: data.originalAuthor,
		originalLink: data.originalLink,
		pushToFeed: data.pushToFeed,
		ensureOriginal: data.ensureOriginal,
		videoTagList: data.videoTagList ?? [],
	}
	const uploadVideoResponse = await updateVideoService(uploadVideoRequest, uuid, token)
	ctx.body = uploadVideoResponse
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
	const token = ctx.cookies.get('token')
	const uuid = ctx.cookies.get('uuid')
	const userDataBootstrapHint = ctx.cookies.get('user-data-bootstrap-hint')
	const getThumbVideoResponse = await getThumbVideoService(uuid, token, userDataBootstrapHint)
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
	const videoId = ctx.query.videoId as string
	const uploadVideoRequest: GetVideoByKvidRequestDto = {
		videoId: videoId ? parseInteger(videoId) : -1, // WARN -1 means you can't find any video
	}
	const getVideoByKvidResponse = await getVideoByKvidService(uploadVideoRequest, uuid, token)
	ctx.body = getVideoByKvidResponse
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
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const getVideoFileTusEndpointRequest: GetVideoFileTusEndpointRequestDto = {
		uploadLength: parseInteger(ctx.get('Upload-Length')),
		uploadMetadata: ctx.get('Upload-Metadata') || '',
	}

	const destination = await getVideoFileTusEndpointService(uuid, token, getVideoFileTusEndpointRequest)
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
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	ctx.body = await getVideoCoverUploadSignedUrlService(uuid, token)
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
 * 删除当前投稿者自己的视频或撤回待审核稿件
 * @param ctx 包含视频 ID 和登录凭据的请求上下文
 * @param next 后续中间件
 * @returns 将删除结果写入响应
 */
export const deleteSelfVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const data = ctx.request.body as Partial<DeleteVideoRequestDto>
	const request: DeleteVideoRequestDto = { videoId: data?.videoId ?? -1 }

	ctx.body = await deleteSelfVideoService(request, uuid, token, ctx.elasticsearchClient)
	await next()
}

/**
 * 管理员根据视频 ID 删除已公开视频
 * @param ctx 包含视频 ID 和管理员登录凭据的请求上下文
 * @param next 后续中间件
 * @returns 将删除结果写入响应
 */
export const adminDeleteVideoController = async (ctx: koaCtx, next: koaNext) => {
	const adminUuid = ctx.cookies.get('uuid')
	const adminToken = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid: adminUuid, apiPath: ctx.path }, ctx)) {
		ctx.body = `管理员删除视频失败，${ctx.body}`
		return
	}

	const data = ctx.request.body as Partial<DeleteVideoRequestDto>
	const deleteVideoRequest: DeleteVideoRequestDto = {
		videoId: data?.videoId ?? -1,
	}

	const esClient = ctx.elasticsearchClient
	ctx.body = await adminDeleteVideoService(deleteVideoRequest, adminUuid, adminToken, esClient)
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

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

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

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ApprovePendingReviewVideoRequestDto>
	const approvePendingReviewVideoRequest: ApprovePendingReviewVideoRequestDto = {
		videoId: data.videoId ?? -1,
	}

	ctx.body = await approvePendingReviewVideoService(approvePendingReviewVideoRequest, uuid, token, ctx.elasticsearchClient)
	await next()
}

