import {
	adminDeleteDanmakuService,
	deleteSelfDanmakuService,
	emitDanmakuService,
	getDanmakuListByKvidService,
	getSelfDanmakuListService,
} from '../service/DanmakuService.js'
import { limitPageSize, parseInteger } from '../common/ValidTool.js'
import { isPassRbacCheck } from '../service/RbacService.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'
import { DeleteDanmakuRequestDto, EmitDanmakuRequestDto, GetDanmakuByKvidRequestDto, GetSelfDanmakuListRequestDto } from './DanmakuControllerDto.js'

/**
 * 用户发送弹幕
 * @param ctx context
 * @param next context
 * @returns 发送弹幕的结果
 */
export const emitDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const data = ctx.request.body as Partial<EmitDanmakuRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const emitDanmakuRequest: EmitDanmakuRequestDto = {
		/** 非空 - KVID 视频 ID */
		videoId: data.videoId,
		/** 非空 - 弹幕发送的时机，单位：秒（支持小数） */
		time: data.time,
		/** 非空 - 弾幕文本 */
		text: data.text,
		/** 非空 - 弾幕颜色 */
		color: data.color,
		/** 非空 - 弹幕字体大小，后端只存储三种数据，在前端再根据类型映射为 css 可用的像素 */
		fontSize: data.fontSize,
		/** 非空 - 弹幕发射模式，默认 'rtl' —— 从右舷向左发射 */
		mode: data.mode,
		/** 非空 - 是否启用彩虹弹幕，默认不启用 */
		enableRainbow: data.enableRainbow,
	}
	const emitDanmakuResponse = await emitDanmakuService(emitDanmakuRequest, uuid, token)
	ctx.body = emitDanmakuResponse
	await next()
}

/**
 * 根据 KVID 获取弹幕列表
 * 该接口会根据用户的登录状态返回不同的数据
 * @param ctx context
 * @param next context
 * @returns 根据 KVID 获取弹幕列表的请求响应
 */
export const getDanmakuListByKvidController = async (ctx: koaCtx, next: koaNext) => {
	const videoId = ctx.query.videoId as string
	const getDanmakuByKvidRequest: GetDanmakuByKvidRequestDto = {
		videoId: videoId ? parseInteger(videoId) : -1, // WARN -1 means you can't find any video
	}
	const uid = parseInteger(ctx.cookies.get('uid'), -1)
	const uuid = ctx.cookies.get('uuid')
	const userDataBootstrapHint = ctx.cookies.get('user-data-bootstrap-hint')
	const danmakuListResponse = await getDanmakuListByKvidService(getDanmakuByKvidRequest, uid, uuid, userDataBootstrapHint)
	ctx.body = danmakuListResponse
	await next()
}

/**
 * 管理员删除弹幕
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const adminDeleteDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<DeleteDanmakuRequestDto>
	const request: DeleteDanmakuRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await adminDeleteDanmakuService(request, uid, token)
	await next()
}

/**
 * 作者删除自己的弹幕
 * @param ctx context
 * @param next next
 */
export const deleteSelfDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<DeleteDanmakuRequestDto>
	const request: DeleteDanmakuRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await deleteSelfDanmakuService(request, uid, token)
	await next()
}

/**
 * 本人弹幕三态列表
 * @param ctx context
 * @param next next
 */
export const getSelfDanmakuListController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const request: GetSelfDanmakuListRequestDto = {
		page: ctx.query.page ? parseInteger(ctx.query.page as string) : undefined,
		pageSize: ctx.query.pageSize ? limitPageSize(ctx.query.pageSize as string) : undefined,
	}
	ctx.body = await getSelfDanmakuListService(request, uid, token)
	await next()
}
