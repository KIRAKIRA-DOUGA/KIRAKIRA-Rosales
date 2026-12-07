import { limitPageSize, parseInteger } from '../common/ValidTool.js'
import { isPassRbacCheck } from '../service/RbacService.js'
import {
	approveReviewCommentService,
	approveReviewDanmakuService,
	claimReviewCommentByRouteService,
	claimReviewCommentService,
	claimReviewDanmakuByIdService,
	claimReviewDanmakuService,
	getReviewCommentHighlightListService,
	getReviewCommentMineService,
	getReviewDanmakuHighlightListService,
	getReviewDanmakuMineService,
	highlightReviewCommentService,
	highlightReviewDanmakuService,
	rejectReviewCommentService,
	rejectReviewDanmakuService,
	releaseReviewCommentService,
	releaseReviewDanmakuService,
	unhighlightReviewCommentService,
	unhighlightReviewDanmakuService,
} from '../service/ReviewCommentDanmakuService.js'
import {
	approveReviewAppealService,
	claimReviewAppealByIdService,
	claimReviewAppealService,
	createReviewAppealService,
	getMyRejectedContentListService,
	getMyReviewAppealListService,
	getReviewAppealAdminMineService,
	rejectReviewAppealService,
	releaseReviewAppealService,
} from '../service/ReviewAppealService.js'
import {
	deleteReviewHighlightCommentService,
	emitReviewHighlightCommentService,
	listReviewHighlightCommentService,
	updateReviewHighlightCommentService,
} from '../service/ReviewHighlightCommentService.js'
import {
	createReviewKeywordService,
	deleteReviewKeywordService,
	listReviewKeywordService,
	updateReviewKeywordService,
} from '../service/ReviewKeywordService.js'
import {
	approveReviewVideoService,
	claimReviewVideoByIdService,
	claimReviewVideoService,
	getReviewVideoHighlightListService,
	getReviewVideoMineService,
	highlightReviewVideoService,
	listReviewLogService,
	rejectReviewVideoService,
	releaseReviewVideoService,
	unhighlightReviewVideoService,
} from '../service/ReviewService.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'
import {
	CreateReviewAppealRequestDto,
	CreateReviewKeywordRequestDto,
	DeleteReviewHighlightCommentRequestDto,
	DeleteReviewKeywordRequestDto,
	EmitReviewHighlightCommentRequestDto,
	GetReviewHighlightCommentListRequestDto,
	GetReviewLogListRequestDto,
	RejectReviewAppealRequestDto,
	RejectReviewCommentRequestDto,
	RejectReviewDanmakuRequestDto,
	RejectReviewVideoRequestDto,
	ReviewAppealByIdRequestDto,
	ReviewCommentByRouteRequestDto,
	ReviewDanmakuByIdRequestDto,
	ReviewHighlightTargetType,
	ReviewVideoByIdRequestDto,
	UpdateReviewHighlightCommentRequestDto,
	UpdateReviewKeywordRequestDto,
} from './ReviewControllerDto.js'

/**
 * 随机领取一条待审视频
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await claimReviewVideoService(uid, token)
	await next()
}

/**
 * 指定 ID 领取一条待审视频
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewVideoByIdController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewVideoByIdRequestDto>
	const request: ReviewVideoByIdRequestDto = {
		videoId: data.videoId ?? -1,
	}
	ctx.body = await claimReviewVideoByIdService(request, uid, token)
	await next()
}

/**
 * 退回已领取的待审视频
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const releaseReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewVideoByIdRequestDto>
	const request: ReviewVideoByIdRequestDto = {
		videoId: data.videoId ?? -1,
	}
	ctx.body = await releaseReviewVideoService(request, uid, token)
	await next()
}

/**
 * 获取当前管理员已领取的待审视频
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewVideoMineController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewVideoMineService(uid, token)
	await next()
}

/**
 * 通过待审视频（领取人或高亮池）
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const approveReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewVideoByIdRequestDto>
	const request: ReviewVideoByIdRequestDto = {
		videoId: data.videoId ?? -1,
	}
	ctx.body = await approveReviewVideoService(request, uid, token, ctx.elasticsearchClient)
	await next()
}

/**
 * 驳回待审视频
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const rejectReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<RejectReviewVideoRequestDto>
	const request: RejectReviewVideoRequestDto = {
		videoId: data.videoId ?? -1,
		reason: data.reason ?? '',
	}
	ctx.body = await rejectReviewVideoService(request, uid, token, ctx.elasticsearchClient)
	await next()
}

/**
 * 将已领取视频移入高亮池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const highlightReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewVideoByIdRequestDto>
	const request: ReviewVideoByIdRequestDto = {
		videoId: data.videoId ?? -1,
	}
	ctx.body = await highlightReviewVideoService(request, uid, token)
	await next()
}

/**
 * 将高亮视频退回普通池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const unhighlightReviewVideoController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewVideoByIdRequestDto>
	const request: ReviewVideoByIdRequestDto = {
		videoId: data.videoId ?? -1,
	}
	ctx.body = await unhighlightReviewVideoService(request, uid, token)
	await next()
}

/**
 * 获取视频高亮审核池列表
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewVideoHighlightListController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewVideoHighlightListService(uid, token)
	await next()
}

/**
 * 列出审核关键词
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const listReviewKeywordController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await listReviewKeywordService(uid, token)
	await next()
}

/**
 * 创建审核关键词
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const createReviewKeywordController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<CreateReviewKeywordRequestDto>
	ctx.body = await createReviewKeywordService({ keyword: data.keyword ?? '' }, uid, token)
	await next()
}

/**
 * 更新审核关键词
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const updateReviewKeywordController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<UpdateReviewKeywordRequestDto>
	ctx.body = await updateReviewKeywordService({
		keywordId: data.keywordId ?? '',
		enabled: data.enabled,
		keyword: data.keyword,
	}, uid, token)
	await next()
}

/**
 * 删除审核关键词
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const deleteReviewKeywordController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<DeleteReviewKeywordRequestDto>
	ctx.body = await deleteReviewKeywordService({ keywordId: data.keywordId ?? '' }, uid, token)
	await next()
}

/**
 * 随机领取一条待审评论
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await claimReviewCommentService(uid, token)
	await next()
}

/**
 * 指定路由领取一条待审评论
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewCommentByRouteController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewCommentByRouteRequestDto>
	const request: ReviewCommentByRouteRequestDto = {
		commentRoute: data.commentRoute ?? '',
	}
	ctx.body = await claimReviewCommentByRouteService(request, uid, token)
	await next()
}

/**
 * 退回已领取的待审评论
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const releaseReviewCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewCommentByRouteRequestDto>
	const request: ReviewCommentByRouteRequestDto = {
		commentRoute: data.commentRoute ?? '',
	}
	ctx.body = await releaseReviewCommentService(request, uid, token)
	await next()
}

/**
 * 获取当前管理员已领取的待审评论
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewCommentMineController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewCommentMineService(uid, token)
	await next()
}

/**
 * 通过待审评论（领取人或高亮池）
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const approveReviewCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewCommentByRouteRequestDto>
	const request: ReviewCommentByRouteRequestDto = {
		commentRoute: data.commentRoute ?? '',
	}
	ctx.body = await approveReviewCommentService(request, uid, token)
	await next()
}

/**
 * 驳回待审评论
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const rejectReviewCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<RejectReviewCommentRequestDto>
	const request: RejectReviewCommentRequestDto = {
		commentRoute: data.commentRoute ?? '',
		reason: data.reason ?? '',
	}
	ctx.body = await rejectReviewCommentService(request, uid, token)
	await next()
}

/**
 * 将已领取评论移入高亮池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const highlightReviewCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewCommentByRouteRequestDto>
	const request: ReviewCommentByRouteRequestDto = {
		commentRoute: data.commentRoute ?? '',
	}
	ctx.body = await highlightReviewCommentService(request, uid, token)
	await next()
}

/**
 * 将高亮评论退回普通池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const unhighlightReviewCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewCommentByRouteRequestDto>
	const request: ReviewCommentByRouteRequestDto = {
		commentRoute: data.commentRoute ?? '',
	}
	ctx.body = await unhighlightReviewCommentService(request, uid, token)
	await next()
}

/**
 * 获取评论高亮审核池列表
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewCommentHighlightListController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewCommentHighlightListService(uid, token)
	await next()
}

/**
 * 随机领取一条待审弹幕
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await claimReviewDanmakuService(uid, token)
	await next()
}

/**
 * 指定 ID 领取一条待审弹幕
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewDanmakuByIdController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewDanmakuByIdRequestDto>
	const request: ReviewDanmakuByIdRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await claimReviewDanmakuByIdService(request, uid, token)
	await next()
}

/**
 * 退回已领取的待审弹幕
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const releaseReviewDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewDanmakuByIdRequestDto>
	const request: ReviewDanmakuByIdRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await releaseReviewDanmakuService(request, uid, token)
	await next()
}

/**
 * 获取当前管理员已领取的待审弹幕
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewDanmakuMineController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewDanmakuMineService(uid, token)
	await next()
}

/**
 * 通过待审弹幕（领取人或高亮池）
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const approveReviewDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewDanmakuByIdRequestDto>
	const request: ReviewDanmakuByIdRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await approveReviewDanmakuService(request, uid, token)
	await next()
}

/**
 * 驳回待审弹幕
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const rejectReviewDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<RejectReviewDanmakuRequestDto>
	const request: RejectReviewDanmakuRequestDto = {
		danmakuId: data.danmakuId ?? '',
		reason: data.reason ?? '',
	}
	ctx.body = await rejectReviewDanmakuService(request, uid, token)
	await next()
}

/**
 * 将已领取弹幕移入高亮池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const highlightReviewDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewDanmakuByIdRequestDto>
	const request: ReviewDanmakuByIdRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await highlightReviewDanmakuService(request, uid, token)
	await next()
}

/**
 * 将高亮弹幕退回普通池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const unhighlightReviewDanmakuController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewDanmakuByIdRequestDto>
	const request: ReviewDanmakuByIdRequestDto = {
		danmakuId: data.danmakuId ?? '',
	}
	ctx.body = await unhighlightReviewDanmakuService(request, uid, token)
	await next()
}

/**
 * 获取弹幕高亮审核池列表
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewDanmakuHighlightListController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewDanmakuHighlightListService(uid, token)
	await next()
}

/**
 * 列出高亮意见
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const listReviewHighlightCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const request: GetReviewHighlightCommentListRequestDto = {
		targetType: ctx.query.targetType as ReviewHighlightTargetType,
		targetId: (ctx.query.targetId as string) ?? '',
	}
	ctx.body = await listReviewHighlightCommentService(request, uid, token)
	await next()
}

/**
 * 发表高亮意见
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const emitReviewHighlightCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<EmitReviewHighlightCommentRequestDto>
	const request: EmitReviewHighlightCommentRequestDto = {
		targetType: data.targetType as ReviewHighlightTargetType,
		targetId: data.targetId ?? '',
		text: data.text ?? '',
	}
	ctx.body = await emitReviewHighlightCommentService(request, uid, token)
	await next()
}

/**
 * 更新高亮意见（仅作者本人）
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const updateReviewHighlightCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<UpdateReviewHighlightCommentRequestDto>
	const request: UpdateReviewHighlightCommentRequestDto = {
		highlightCommentId: data.highlightCommentId ?? '',
		text: data.text ?? '',
	}
	ctx.body = await updateReviewHighlightCommentService(request, uid, token)
	await next()
}

/**
 * 删除高亮意见（作者本人或任意审核管理员）
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const deleteReviewHighlightCommentController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<DeleteReviewHighlightCommentRequestDto>
	const highlightCommentId = data.highlightCommentId
		?? (ctx.query.highlightCommentId as string)
		?? ''
	const request: DeleteReviewHighlightCommentRequestDto = { highlightCommentId }
	ctx.body = await deleteReviewHighlightCommentService(request, uid, token)
	await next()
}

/**
 * 分页查询审核操作日志
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const listReviewLogController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const request: GetReviewLogListRequestDto = {
		targetType: ctx.query.targetType as string | undefined,
		targetId: ctx.query.targetId as string | undefined,
		page: ctx.query.page ? parseInteger(ctx.query.page as string) : undefined,
		pageSize: ctx.query.pageSize ? limitPageSize(ctx.query.pageSize as string) : undefined,
	}
	ctx.body = await listReviewLogService(request, uid, token)
	await next()
}

/**
 * 作者创建申诉
 * @param ctx context
 * @param next next
 */
export const createReviewAppealController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<CreateReviewAppealRequestDto>
	const request: CreateReviewAppealRequestDto = {
		targetType: data.targetType as CreateReviewAppealRequestDto['targetType'],
		targetId: data.targetId ?? '',
		appealReason: data.appealReason ?? '',
	}
	ctx.body = await createReviewAppealService(request, uid, token)
	await next()
}

/**
 * 我的申诉列表
 * @param ctx context
 * @param next next
 */
export const getMyReviewAppealListController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getMyReviewAppealListService(uid, token)
	await next()
}

/**
 * 我的已驳回内容摘要
 * @param ctx context
 * @param next next
 */
export const getMyRejectedContentListController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getMyRejectedContentListService(uid, token)
	await next()
}

/**
 * 随机领取一条申诉
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewAppealController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await claimReviewAppealService(uid, token)
	await next()
}

/**
 * 指定领取一条申诉
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const claimReviewAppealByIdController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewAppealByIdRequestDto>
	const request: ReviewAppealByIdRequestDto = {
		appealId: data.appealId ?? '',
	}
	ctx.body = await claimReviewAppealByIdService(request, uid, token)
	await next()
}

/**
 * 退回已领取申诉
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const releaseReviewAppealController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewAppealByIdRequestDto>
	const request: ReviewAppealByIdRequestDto = {
		appealId: data.appealId ?? '',
	}
	ctx.body = await releaseReviewAppealService(request, uid, token)
	await next()
}

/**
 * 当前管理员已领取的申诉
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const getReviewAppealAdminMineController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	ctx.body = await getReviewAppealAdminMineService(uid, token)
	await next()
}

/**
 * 通过申诉并恢复内容进待审池
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const approveReviewAppealController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<ReviewAppealByIdRequestDto>
	const request: ReviewAppealByIdRequestDto = {
		appealId: data.appealId ?? '',
	}
	ctx.body = await approveReviewAppealService(request, uid, token)
	await next()
}

/**
 * 驳回申诉
 * WARN: 仅限管理员
 * @param ctx context
 * @param next next
 */
export const rejectReviewAppealController = async (ctx: koaCtx, next: koaNext) => {
	const uid = parseInteger(ctx.cookies.get('uid'))
	const token = ctx.cookies.get('token')

	if (!await isPassRbacCheck({ uid, apiPath: ctx.path }, ctx)) {
		return
	}

	const data = ctx.request.body as Partial<RejectReviewAppealRequestDto>
	const request: RejectReviewAppealRequestDto = {
		appealId: data.appealId ?? '',
		reason: data.reason ?? '',
	}
	ctx.body = await rejectReviewAppealService(request, uid, token)
	await next()
}
