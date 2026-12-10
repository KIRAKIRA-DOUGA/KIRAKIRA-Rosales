import { limitPageSize, parseInteger } from '../common/ValidTool.js'
import { highlightStances } from '../dbPool/schema/VideoReviewSchema.js'
import { discardCreatorRevision } from '../service/CreatorVideoReviewService.js'
import { checkUserByRbac } from '../service/RbacService.js'
import { checkUserTokenByUuidService, getUserUid } from '../service/UserService.js'
import { ReviewPermissions, commentReviewVideo, getReviewVideoDetail, listReviewVideos, moderateReviewVideo, previewReviewVideo } from '../service/VideoReviewAdminService.js'
import { ReviewDecision, claimReviewVideo, decideReviewVideo, getReviewPoolStatus, releaseReviewClaim, renewReviewClaim } from '../service/VideoReviewService.js'
import { ReviewActor, ReviewContext, VideoReviewError } from '../service/VideoReviewStore.js'
import { logging } from '../service/loggingService.js'
import { koaCtx, koaNext } from '../type/koaTypes.js'

const permissionPaths = {
	decide: '/video/review/decide',
	preview: '/video/admin/refreshAssetLink',
	lock: '/video/admin/lock',
	unlock: '/video/admin/unlock',
	delete: '/video/admin/delete',
	highlight: '/video/review/highlight',
	unhighlight: '/video/review/unhighlight',
	comment: '/video/review/highlight/comment',
	forceHighlight: '/video/review/highlight/force',
} satisfies Record<keyof ReviewPermissions, string>

const highlightDecisionPath = '/video/review/highlight/decide'
const invalid = () => new VideoReviewError('INVALID_REQUEST', '请求参数不合法', 400)

const canUse = async (actor: ReviewActor, apiPath: string): Promise<boolean> => (await checkUserByRbac({ uuid: actor.uuid, apiPath })).status === 200

const getPermissions = async (actor: ReviewActor): Promise<ReviewPermissions> => Object.fromEntries(
	await Promise.all(Object.entries(permissionPaths).map(async ([name, path]) => [name, await canUse(actor, path)])),
) as ReviewPermissions

const handler = (run: (ctx: koaCtx, actor: ReviewActor, body: Record<string, unknown>) => Promise<object>, authorization: 'admin' | 'owner' = 'admin') =>
	async (ctx: koaCtx, next: koaNext): Promise<void> => {
		ctx.set('Cache-Control', 'private, no-store')
		try {
			const uuid = ctx.cookies.get('uuid')
			const token = ctx.cookies.get('token')
			if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
				throw new VideoReviewError('UNAUTHENTICATED', '请先登录', 401)
			}
			const actor = { uuid, uid: await getUserUid(uuid) ?? undefined }
			if (authorization === 'admin' && !await canUse(actor, ctx.path)) {
				throw new VideoReviewError('FORBIDDEN', '当前账号没有该操作权限', 403)
			}
			const input: unknown = ctx.request.body
			if ((input ?? undefined) !== undefined && (typeof input !== 'object' || Array.isArray(input))) { throw invalid() }
			ctx.body = await run(ctx, actor, (input ?? {}) as Record<string, unknown>)
		} catch (error) {
			if (error instanceof VideoReviewError) {
				ctx.status = error.status
				ctx.body = { success: false, code: error.code, message: error.message }
			} else {
				logging('ERROR', '视频审核接口处理失败', error, { path: ctx.path })
				ctx.status = 500
				ctx.body = { success: false, code: 'INTERNAL_ERROR', message: '视频审核操作失败' }
			}
		}
		await next()
	}

const id = (value: unknown): number => {
	const parsed = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value)) ? parseInteger(value) : undefined
	if (parsed === undefined || !Number.isSafeInteger(parsed) || parsed < 1) { throw invalid() }
	return parsed
}

const text = (value: unknown, max: number): string | undefined => {
	if (value === undefined) { return undefined }
	if (typeof value !== 'string' || value.length > max) { throw invalid() }
	return value.trim()
}

const mandatory = (value: unknown, max: number): string => {
	const result = text(value, max)
	if (!result) { throw invalid() }
	return result
}

const context = (body: Record<string, unknown>): ReviewContext => ({
	videoId: id(body.videoId),
	reviewVersion: id(body.reviewVersion),
	requestId: mandatory(body.requestId, 100),
	requestBody: body,
	claimId: text(body.claimId, 50),
	highlightSessionId: text(body.highlightSessionId, 50),
})

const parseDecisions = (input: unknown): ReviewDecision[] => {
	if (!Array.isArray(input) || !input.length || input.length > 1000) { throw invalid() }
	return input.map((item: unknown) => {
		if (!item || typeof item !== 'object') { throw invalid() }
		const value = item as Record<string, unknown>
		const target = mandatory(value.target, 70)
		if (!/^(video|metadata|(?:part|partSource|partTitle):[a-f0-9]{24})$/.test(target) || (value.result !== 'approve' && value.result !== 'reject')) {
			throw invalid()
		}
		const codes = value.reasonCodes
		if (codes !== undefined && (!Array.isArray(codes) || codes.length > 10)) { throw invalid() }
		text(value.reasonDetail, 2000)
		return { target, result: value.result, reasonCodes: Array.isArray(codes) ? codes.map(code => mandatory(code, 80)) : undefined, reasonDetail: typeof value.reasonDetail === 'string' ? value.reasonDetail : undefined }
	})
}

const listHandler = (highlighted: boolean) => handler(async (ctx, actor) => listReviewVideos(actor, {
	page: ctx.query.page === undefined ? 1 : id(ctx.query.page),
	pageSize: limitPageSize(text(ctx.query.pageSize, 12) ?? ''),
	videoId: ctx.query.videoId || ctx.query.kvid ? id(ctx.query.videoId ?? ctx.query.kvid) : undefined,
	uploaderId: ctx.query.uploaderId ? id(ctx.query.uploaderId) : undefined,
	keyword: text(ctx.query.keyword, 160),
	status: text(ctx.query.status, 40),
	videoCategory: text(ctx.query.videoCategory, 40),
}, highlighted, await getPermissions(actor)))

/** 返回视频管理分页。 @param ctx 请求上下文 @param next 后续中间件 @returns 管理列表 */
export const videoAdminListController = listHandler(false)

/** 返回高亮稿件分页。 @param ctx 请求上下文 @param next 后续中间件 @returns 高亮列表 */
export const videoReviewHighlightListController = listHandler(true)

/** 返回管理详情。 @param ctx 请求上下文 @param next 后续中间件 @returns 详情和审核权限 */
export const videoAdminDetailController = handler(async (ctx, actor) => {
	const [permissions, canDecideHighlight] = await Promise.all([getPermissions(actor), canUse(actor, highlightDecisionPath)])
	return getReviewVideoDetail(actor, id(ctx.query.videoId ?? ctx.query.kvid), permissions, canDecideHighlight,
		ctx.query.historyPage === undefined ? 1 : id(ctx.query.historyPage),
		ctx.query.commentPage === undefined ? 1 : id(ctx.query.commentPage), text(ctx.query.highlightSessionId, 50))
})

/** 返回待审池状态。 @param ctx 请求上下文 @param next 后续中间件 @returns 池统计和个人任务 */
export const videoReviewPoolStatusController = handler((_ctx, actor) => getReviewPoolStatus(actor))

/** 领取或恢复审核任务。 @param ctx 请求上下文 @param next 后续中间件 @returns 当前租约 */
export const videoReviewClaimController = handler((_ctx, actor, body) => claimReviewVideo(actor, { requestId: mandatory(body.requestId, 100), requestBody: body }))

/** 续租本人审核任务。 @param ctx 请求上下文 @param next 后续中间件 @returns 当前租约 */
export const videoReviewRenewController = handler((_ctx, actor, body) =>
	renewReviewClaim(actor, { requestId: mandatory(body.requestId, 100), claimId: mandatory(body.claimId, 50), requestBody: body }))

/** 释放本人审核任务。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewReleaseController = handler((_ctx, actor, body) =>
	releaseReviewClaim(actor, { requestId: mandatory(body.requestId, 100), claimId: mandatory(body.claimId, 50), requestBody: body }))

/** 按审核目标提交决策。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewDecideController = handler(async (_ctx, actor, body) =>
	decideReviewVideo(actor, { ...context(body), decisions: parseDecisions(body.decisions) }, await canUse(actor, highlightDecisionPath)))

/** 通过旧入口转交同一审核决策流程。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewLegacyApproveController = handler(async (_ctx, actor, body) =>
	decideReviewVideo(actor, { ...context(body), approveAll: true }, await canUse(actor, highlightDecisionPath)))

/** 以明确的整稿理由打回新稿，指定目标时使用统一决策格式。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewRejectController = handler(async (_ctx, actor, body) =>
	decideReviewVideo(actor, {
		...context(body), decisions: parseDecisions(body.decisions ?? [{ target: 'video', result: 'reject', reasonCodes: body.reasonCodes, reasonDetail: body.reasonDetail }]),
	}, await canUse(actor, highlightDecisionPath)))

const moderate = (action: Parameters<typeof moderateReviewVideo>[1], policy?: Parameters<typeof handler>[1]) =>
	handler(async (_ctx, actor, body) => moderateReviewVideo(actor, action, { ...context(body), reason: text(body.reason, 2000), note: text(body.note, 2000) }, {
		forceHighlight: action === 'highlight' && await canUse(actor, permissionPaths.forceHighlight),
		unhighlight: action === 'unhighlight' && await canUse(actor, permissionPaths.unhighlight),
	}), policy)

/** 锁定稿件。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoAdminLockController = moderate('lock')

/** 解锁稿件。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoAdminUnlockController = moderate('unlock')

/** 管理员软删除稿件。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoAdminDeleteController = moderate('delete')

/** 创作者撤回个人稿件。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewDeleteSelfController = moderate('deleteSelf', 'owner')

/** 发起稿件讨论。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewHighlightController = moderate('highlight')

/** 取消当前高亮轮次。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewUnhighlightController = moderate('unhighlight', 'owner')

/** 发表当前轮次意见。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewCommentController = handler((_ctx, actor, body) => {
	const stance = highlightStances.find(option => option === (body.stance ?? 'neutral'))
	if (!stance) { throw invalid() }
	return commentReviewVideo(actor, { ...context(body), stance, content: mandatory(body.content, 2000) })
})

const preview = (scope: 'admin' | 'owner') => handler((_ctx, actor, body) => {
	const partId = mandatory(body.partId, 24)
	const slot = body.slot
	if (!/^[a-f0-9]{24}$/.test(partId) || (slot !== 'current' && slot !== 'pending')) { throw invalid() }
	return previewReviewVideo(actor, { videoId: id(body.videoId), reviewVersion: id(body.reviewVersion), partId, slot }, scope)
}, scope)

/** 刷新指定稿件素材槽位的管理预览。 @param ctx 请求上下文 @param next 后续中间件 @returns 签发结果 */
export const videoAdminRefreshAssetController = preview('admin')

/** 签发创作者本人非公开素材预览。 @param ctx 请求上下文 @param next 后续中间件 @returns 签发结果 */
export const videoReviewSelfPreviewController = preview('owner')

/** 放弃已打回的修订。 @param ctx 请求上下文 @param next 后续中间件 @returns 操作结果 */
export const videoReviewDiscardRevisionController = handler((_ctx, actor, body) =>
	discardCreatorRevision(actor, { ...context(body), partId: text(body.partId, 24) }), 'owner')

