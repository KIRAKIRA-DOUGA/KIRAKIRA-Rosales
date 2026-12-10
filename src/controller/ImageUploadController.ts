import { koaCtx, koaNext } from '../type/koaTypes.js'
import { completeVideoAssetService, issueVideoAssetUploadService } from '../service/VideoAssetService.js'
import { readAvatar } from '../service/VideoCoverStorageService.js'
import { checkUserTokenByUuidService } from '../service/UserService.js'
import { logging } from '../service/loggingService.js'

/**
 * 提供已保存的用户头像，或为上传者提供未保存头像的预览。
 * @param ctx 带头像文件名和可选登录会话的请求
 * @param next 后续中间件
 * @returns 写入图片流或 HTTP 错误状态
 */
export const getAvatarController = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	try {
		const image = await readAvatar(
			ctx.params?.filename,
			async ownerUUID => uuid === ownerUUID && Boolean(token) && (await checkUserTokenByUuidService(uuid, token)).success,
		)
		if (!image) {
			ctx.status = 404
			ctx.set('Cache-Control', 'no-store')
		} else {
			ctx.type = 'image/jpeg'
			ctx.length = image.size
			ctx.set('Cache-Control', image.published ? 'public, max-age=300' : 'private, no-store')
			ctx.set('Cross-Origin-Resource-Policy', 'cross-origin')
			ctx.set('X-Content-Type-Options', 'nosniff')
			ctx.body = image.body
		}
	} catch (error) {
		logging('ERROR', '读取 COS 用户图片失败', undefined, { reason: error instanceof Error ? error.name : 'unknown' }, { recordingLogs: false })
		ctx.status = 502
		ctx.set('Cache-Control', 'no-store')
	}
	await next()
}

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
