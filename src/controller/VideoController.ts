import { completeVideoAssetService, getSignedManifestService, getVideoAssetUploadPartService, issueVideoAssetUploadService, refreshVideoAssetLinkService } from '../service/VideoAssetService.js'
import { updateCarbonJobService } from '../service/CarbonJobService.js'
import { isPassRbacCheck } from '../service/RbacService.js'
import { checkUserTokenByUuidService } from '../service/UserService.js'
import { approvePendingReviewVideoService, checkVideoExistByKvidService, deleteVideoByKvidService, deleteSelfVideoService, editVideoService, getPendingReviewVideoService, getSelfVideosService, getThumbVideoService, getVideoByKvidService, getVideoByUidRequestService, searchVideoByKeywordService, searchVideoByVideoTagIdService, uploadVideoService, uploaderGetVideoByKvidService } from '../service/VideoService.js'
import { limitPageSize, parseInteger } from '../common/ValidTool.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'
import { ApprovePendingReviewVideoRequestDto, CheckVideoExistRequestDto, DeleteVideoRequestDto, EditVideoRequestDto, GetSelfVideosRequestDto, GetVideoByKvidRequestDto, GetVideoByUidRequestDto, SearchVideoByKeywordRequestDto, SearchVideoByVideoTagIdRequestDto, UploaderGetVideoByKvidRequestDto, UploadVideoRequestDto } from './VideoControllerDto.js'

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
	}
	const uploadVideoResponse = await uploadVideoService(uploadVideoRequest, uuid, token)
	ctx.body = uploadVideoResponse
	await next()
}

/**
 * 编辑视频信息和可选的分 P 列表
 * @param ctx 包含稿件信息和登录凭据的请求上下文
 * @param next 后续中间件
 * @returns 将编辑结果写入响应
 */
export const editVideoController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	const data = (ctx.request.body ?? {}) as Partial<EditVideoRequestDto>
	const { videoPart } = data
	if (videoPart !== undefined && !Array.isArray(videoPart)) {
		ctx.body = { success: false, message: '编辑视频信息失败，分 P 参数不合法' }
		await next()
		return
	}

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
		...(videoPart !== undefined ? { videoPart } : {}),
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
 * 分页获取当前登录创作者名下的稿件及其转码与审核状态
 * @param ctx 包含登录会话 Cookie 和分页查询参数的请求上下文
 * @param next 后续中间件
 * @returns 写入当前页的创作者稿件状态列表和稿件总数
 */
export const getSelfVideosController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	// 重复的查询参数会被解析为数组，只取第一个值
	const page = Array.isArray(ctx.query.page) ? ctx.query.page[0] : ctx.query.page
	const pageSize = Array.isArray(ctx.query.pageSize) ? ctx.query.pageSize[0] : ctx.query.pageSize
	const getSelfVideosRequest: GetSelfVideosRequestDto = {
		pagination: {
			page: parseInteger(page, 1),
			pageSize: pageSize === undefined ? 20 : limitPageSize(pageSize),
		},
	}
	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = await getSelfVideosService(getSelfVideosRequest, uuid, token)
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
 * 获取待审核稿件和包含待审核分 P 的已发布稿件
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
 * 通过待审核稿件或已发布稿件的新增分 P
 * @param ctx context
 * @param next context
 * @returns 将审核结果写入响应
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
 * @returns 写入视频分片上传信息或 COS 封面上传凭证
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

	const body = (ctx.request.body ?? {}) as { kind?: unknown; assetId?: unknown; size?: unknown }
	ctx.body = await issueVideoAssetUploadService(uuid, token, body.kind, body.assetId, body.size)
	await next()
}

/**
 * 为有投稿权限的用户批量签发原片分片的上传地址。
 * @param ctx 含会话、素材 ID、上传代次和分片编号列表的请求
 * @param next 后续中间件
 * @returns 写入按分片编号索引的预签名地址
 */
export const getVideoAssetUploadPartController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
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
	ctx.body = await getVideoAssetUploadPartService(typeof assetId === 'string' ? assetId : '', ctx.request.body, uuid)
	await next()
}

/**
 * 确认 R2 视频后加入转码队列，或生成 COS 封面 JPEG
 * @param ctx 含素材 ID、R2 分片清单或 COS 版本 ID 和登录会话的请求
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
	ctx.body = await completeVideoAssetService(typeof assetId === 'string' ? assetId : '', ctx.request.body, uuid, token)
	await next()
}

/**
 * 处理 Carbon 分档任务的领取、续租、释放、凭证申请和结果回报
 * @param ctx 携带 Carbon Bearer 凭证和任务数据的请求
 * @param next 后续中间件
 * @returns 写入领取或处理结果的状态码
 */
export const updateVideoAssetJobController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const action = ['claim', 'renew', 'release', 'result', 'credentials'].find(name => ctx.path.endsWith(`/${name}`)) ?? ''
	const response = await updateCarbonJobService(ctx.get('Authorization'), action, ctx.request.body, ctx.get('X-Carbon-Tier'))
	ctx.status = response.status
	if (response.body) {
		ctx.body = response.body
	}
	await next()
}

/**
 * 返回带腾讯云 CDN Type D 分片签名的 DASH 主清单。
 * @param ctx 含素材 ID、过期时间和网关令牌的请求上下文
 * @param next 后续中间件
 * @returns 写入 MPD 或 403 响应
 */
export const getVideoManifestController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const expires = typeof ctx.query.e === 'string' ? Number(ctx.query.e) : NaN
	const token = typeof ctx.query.token === 'string' ? ctx.query.token : ''
	const assetId = typeof ctx.params.assetId === 'string' ? ctx.params.assetId : ''
	const manifest = await getSignedManifestService(assetId, expires, token)
	if (!manifest) {
		ctx.status = 403
	} else {
		ctx.type = 'application/dash+xml'
		ctx.set('Cache-Control', 'private, no-store')
		ctx.body = manifest
	}
	await next()
}

/**
 * 为有权观看的请求重新签发分 P 的清单地址。
 * @param ctx 含素材 ID、稿件 ID 和可选登录会话的请求
 * @param next 后续中间件
 * @returns 写入清单地址或错误状态码
 */
export const refreshVideoAssetLinkController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const assetId = typeof ctx.params.assetId === 'string' ? ctx.params.assetId : ''
	const videoId = typeof ctx.query.videoId === 'string' && /^\d+$/.test(ctx.query.videoId) ? Number(ctx.query.videoId) : NaN
	ctx.set('Cache-Control', 'private, no-store')
	const { status, link } = await refreshVideoAssetLinkService(assetId, videoId, ctx.cookies.get('uuid'), ctx.cookies.get('token'))
	ctx.status = status
	if (link) { ctx.body = { link } }
	await next()
}
