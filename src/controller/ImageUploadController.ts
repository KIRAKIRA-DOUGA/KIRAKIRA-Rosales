import { koaCtx, koaNext } from '../type/koaTypes.js'
import { completeVideoAssetService, issueVideoAssetUploadService } from '../service/VideoAssetService.js'

/**
 * 为已登录用户申请头像、背景图或动态分组封面的 COS 上传凭证。
 * @param ctx 带会话和图片用途的请求
 * @param next 后续中间件
 * @returns 写入上传目标或错误
 */
export const issueUserImageUploadController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const body = ctx.request.body as { kind?: unknown; assetId?: unknown } | undefined
	const kind = body?.kind
	ctx.set('Cache-Control', 'private, no-store')
	if (uuid && token && (kind === 'avatar' || kind === 'profile-banner' || kind === 'feed-group-cover')) {
		ctx.body = await issueVideoAssetUploadService(uuid, token, kind, body?.assetId, undefined)
	} else {
		ctx.body = { success: false, message: '图片上传参数或登录会话无效' }
	}
	await next()
}

/**
 * 确认用户图片的 COS 上传版本并生成可展示的成品。
 * @param ctx 带素材 ID、上传版本和会话的请求
 * @param next 后续中间件
 * @returns 写入图片确认结果
 */
export const completeUserImageUploadController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const assetId = ctx.params?.assetId
	ctx.set('Cache-Control', 'private, no-store')
	ctx.body = uuid && token && typeof assetId === 'string'
		? await completeVideoAssetService(assetId, ctx.request.body, uuid, token, true)
		: { success: false, message: '图片确认参数或登录会话无效' }
	await next()
}
