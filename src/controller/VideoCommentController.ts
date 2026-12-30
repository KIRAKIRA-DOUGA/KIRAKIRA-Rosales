import { isPassRbacCheck } from '../service/RbacService.js'
import { adminDeleteVideoCommentService, cancelVideoCommentDownvoteService, cancelVideoCommentUpvoteService, deleteSelfVideoCommentService, emitVideoCommentDownvoteService, emitVideoCommentService, emitVideoCommentUpvoteService, getVideoCommentListByKvidService } from '../service/VideoCommentService.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'
import { AdminDeleteVideoCommentRequestDto, CancelVideoCommentDownvoteRequestDto, CancelVideoCommentUpvoteRequestDto, DeleteSelfVideoCommentRequestDto, EmitVideoCommentDownvoteRequestDto, EmitVideoCommentRequestDto, EmitVideoCommentUpvoteRequestDto, GetVideoCommentByKvidRequestDto } from './VideoCommentControllerDto.js'
import { parseInteger, parseUnsignedInteger } from '../common/ValidTool.js'

/**
 * 用户发送视频评论
 * @param ctx context
 * @param next context
 */
export const emitVideoCommentController = async (ctx: koaCtx, next: koaNext) => {
	const data = ctx.request.body as Partial<EmitVideoCommentRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const emitVideoCommentRequest: EmitVideoCommentRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论正文 */
		text: data.text,
	}
	const emitVideoCommentResponse = await emitVideoCommentService(emitVideoCommentRequest, uuid, token)
	ctx.body = emitVideoCommentResponse
	await next()
}

/**
 * 根据 KVID 获取视频评论列表，并检查当前用户是否对获取到的评论有点赞/点踩，如果有，相应的值会变为 true
 * @param ctx context
 * @param next context
 */
export const getVideoCommentListByKvidController = async (ctx: koaCtx, next: koaNext) => {
	const page = ctx.query.page as string
	const pageSize = ctx.query.pageSize as string
	const getVideoCommentByKvidRequest: GetVideoCommentByKvidRequestDto = {
		videoId: parseUnsignedInteger(ctx.query.videoId),
		pagination: {
			page: parseInteger(page || '1') ?? 1,
			pageSize: parseInteger(pageSize) ?? Number.MAX_SAFE_INTEGER,
		},
	}
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const videoCommentListResponse = await getVideoCommentListByKvidService(getVideoCommentByKvidRequest, uuid, token)
	ctx.body = videoCommentListResponse
	await next()
}

/**
 * 用户为视频评论点赞
 * @param ctx context
 * @param next context
 */
export const emitVideoCommentUpvoteController = async (ctx: koaCtx, next: koaNext) => {
	const data = (ctx.request.body ?? {}) as Partial<EmitVideoCommentUpvoteRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path, denyBlocked: true }, ctx)) {
		return
	}

	const emitVideoCommentUpvoteRequest: EmitVideoCommentUpvoteRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论的业务唯一标识 */
		commentRoute: data.commentRoute,
	}
	const emitVideoCommentUpvoteResponse = await emitVideoCommentUpvoteService(emitVideoCommentUpvoteRequest, uuid, token)
	ctx.body = emitVideoCommentUpvoteResponse
	await next()
}

/**
 * 用户为视频评论点踩
 * @param ctx context
 * @param next context
 */
export const emitVideoCommentDownvoteController = async (ctx: koaCtx, next: koaNext) => {
	const data = (ctx.request.body ?? {}) as Partial<EmitVideoCommentDownvoteRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path, denyBlocked: true }, ctx)) {
		return
	}

	const emitVideoCommentDownvoteRequest: EmitVideoCommentDownvoteRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论的业务唯一标识 */
		commentRoute: data.commentRoute,
	}
	const emitVideoCommentDownvoteResponse = await emitVideoCommentDownvoteService(emitVideoCommentDownvoteRequest, uuid, token)
	ctx.body = emitVideoCommentDownvoteResponse
	await next()
}

/**
 * 用户取消一个视频评论的点赞
 * @param ctx context
 * @param next context
 */
export const cancelVideoCommentUpvoteController = async (ctx: koaCtx, next: koaNext) => {
	const data = (ctx.request.body ?? {}) as Partial<CancelVideoCommentUpvoteRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path, denyBlocked: true }, ctx)) {
		return
	}

	const cancelVideoCommentUpvoteRequest: CancelVideoCommentUpvoteRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论的业务唯一标识 */
		commentRoute: data.commentRoute,
	}
	const emitVideoCommentResponse = await cancelVideoCommentUpvoteService(cancelVideoCommentUpvoteRequest, uuid, token)
	ctx.body = emitVideoCommentResponse
	await next()
}

/**
 * 用户取消一个视频评论的点踩
 * @param ctx context
 * @param next context
 */
export const cancelVideoCommentDownvoteController = async (ctx: koaCtx, next: koaNext) => {
	const data = (ctx.request.body ?? {}) as Partial<CancelVideoCommentDownvoteRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path, denyBlocked: true }, ctx)) {
		return
	}

	const cancelVideoCommentDownvoteRequest: CancelVideoCommentDownvoteRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论的业务唯一标识 */
		commentRoute: data.commentRoute,
	}
	const emitVideoCommentResponse = await cancelVideoCommentDownvoteService(cancelVideoCommentDownvoteRequest, uuid, token)
	ctx.body = emitVideoCommentResponse
	await next()
}

/**
 * 删除一条自己发布的视频评论
 * @param ctx context
 * @param next context
 */
export const deleteSelfVideoCommentController = async (ctx: koaCtx, next: koaNext) => {
	const data = ctx.request.body as Partial<DeleteSelfVideoCommentRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')
	const deleteSelfVideoCommentRequest: DeleteSelfVideoCommentRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论的路由 */
		commentRoute: data.commentRoute,
	}
	const deleteSelfVideoCommentResponse = await deleteSelfVideoCommentService(deleteSelfVideoCommentRequest, uuid, token)
	ctx.body = deleteSelfVideoCommentResponse
	await next()
}

/**
 * 管理员删除一条视频评论
 * @param ctx context
 * @param next context
 */
export const adminDeleteVideoCommentController = async (ctx: koaCtx, next: koaNext) => {
	const data = ctx.request.body as Partial<AdminDeleteVideoCommentRequestDto>
	const uuid = ctx.cookies.get('uuid')
	const token = ctx.cookies.get('token')

	// RBAC 权限验证
	if (!await isPassRbacCheck({ uuid, apiPath: ctx.path }, ctx)) {
		return
	}

	const adminDeleteVideoCommentRequest: AdminDeleteVideoCommentRequestDto = {
		/** KVID 视频 ID */
		videoId: data.videoId,
		/** 评论的路由 */
		commentRoute: data.commentRoute,
	}
	const adminDeleteVideoCommentResponse = await adminDeleteVideoCommentService(adminDeleteVideoCommentRequest, uuid, token)
	ctx.body = adminDeleteVideoCommentResponse
	await next()
}
