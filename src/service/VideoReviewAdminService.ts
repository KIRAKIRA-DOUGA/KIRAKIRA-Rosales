import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { FilterQuery, InferSchemaType } from 'mongoose'
import { countDataFromMongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { UserInfoSchema } from '../dbPool/schema/UserSchema.js'
import { HighlightStance, ReviewReasonTemplateSchema, VideoHighlightCommentSchema, VideoReviewLogSchema } from '../dbPool/schema/VideoReviewSchema.js'
import { ReviewVideo, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { getLegacyVideoPartLink, getPrivateVideoAssetPreviewService } from './VideoAssetService.js'
import { getReviewStatus, isPartPublic, isVideoPublic } from './ReviewStateService.js'
import { enqueueVideoSearchSync } from './VideoSearchSyncService.js'
import { markRetiredReviewAssets } from './VideoReviewService.js'
import { Asset, ReviewActor, ReviewContext, ReviewSuccess, VideoReviewError, checkReviewActor, checkReviewUnlocked, checkReviewVersion, closedHighlight, consumeReviewClaim, findReviewClaim, getReviewAssetState, getReviewReadiness, getReviewTargets, hasReviewTargets, logVideoReview, normalizedReviewMetadata, readReviewAssets, readReviewVideo, reviewInsert, reviewPartId, reviewRead, reviewTasksFilter, runReviewMutation, writeReviewVideo } from './VideoReviewStore.js'

export type ReviewPermissions = Record<'decide' | 'preview' | 'lock' | 'unlock' | 'delete' | 'highlight' | 'unhighlight' | 'comment' | 'forceHighlight', boolean>
type AdminFilter = { page: number; pageSize: number; videoId?: number; uploaderId?: number; keyword?: string; status?: string; videoCategory?: string }
type ReviewModeration = 'lock' | 'unlock' | 'highlight' | 'unhighlight' | 'delete' | 'deleteSelf'
type PreviewRequest = Pick<ReviewContext, 'videoId' | 'reviewVersion'> & { partId: string; slot: 'current' | 'pending' }

const reasonDetails = (item: { rejectReasonCodes?: string[] | null; rejectReasonSnapshot?: unknown; rejectReasonDetail?: string | null }) => ({
	rejectReasonCodes: item.rejectReasonCodes ?? undefined,
	rejectReasonSnapshot: item.rejectReasonSnapshot,
	rejectReasonDetail: item.rejectReasonDetail ?? undefined,
})

/** 生成审核或创作者接口所用的非公开状态摘要。 @param video 当前稿件 @param assets 相关素材 @returns 状态及各分 P 信息 */
export const describeReviewVideo = (video: ReviewVideo, assets: Map<string, Asset>) => {
	const videoPart = video.videoPart.map(part => {
		const currentAsset = assets.get(part.assetId ?? '')
		const pendingAsset = assets.get(part.pendingAssetId ?? '')
		return {
			partId: reviewPartId(part),
			id: part.id,
			videoPartTitle: part.videoPartTitle,
			pendingTitle: part.pendingTitle ?? undefined,
			assetId: part.assetId ?? undefined,
			reviewStatus: getReviewStatus(part),
			...reasonDetails(part),
			pendingAssetId: part.pendingAssetId ?? undefined,
			pendingAssetStatus: part.pendingAssetStatus ?? undefined,
			pendingAssetReason: part.pendingAssetReason ?? undefined,
			processingState: getReviewAssetState(currentAsset, 'video', video.uploaderUUID, part.assetId ? undefined : part.link),
			pendingProcessingState: part.pendingAssetId ? getReviewAssetState(pendingAsset, 'video', video.uploaderUUID) : undefined,
			tiers: currentAsset?.tiers && Object.fromEntries(Object.entries(currentAsset.tiers).map(([name, tier]) => [name, tier.state])),
			pendingTiers: pendingAsset?.tiers && Object.fromEntries(Object.entries(pendingAsset.tiers).map(([name, tier]) => [name, tier.state])),
		}
	})
	const { status, reason, submittedAt, ...proposed } = video.pendingRevision ?? {}
	const metadataDiff: { field: string; current: unknown; proposed: unknown; partId?: string }[] = []
	if (video.pendingRevision) {
		const currentValues = normalizedReviewMetadata(video)
		const proposedValues = normalizedReviewMetadata(video.pendingRevision)
		for (const field of Object.keys(proposedValues) as (keyof typeof proposedValues)[]) {
			if (!isDeepStrictEqual(currentValues[field], proposedValues[field])) {
				metadataDiff.push({ field, current: video[field] ?? null, proposed: video.pendingRevision[field] ?? null })
			}
		}
	}
	for (const part of videoPart) {
		if (part.pendingTitle) {
			metadataDiff.push({ field: 'videoPartTitle', partId: part.partId, current: part.videoPartTitle, proposed: part.pendingTitle })
		}
	}
	const assetState = getReviewReadiness(video, assets)
	return {
		reviewStatus: getReviewStatus(video),
		reviewVersion: video.reviewVersion ?? 1,
		...reasonDetails(video),
		isLocked: video.isLocked === true,
		lockReason: video.lockReason ?? undefined,
		isHighlighted: video.isHighlighted === true,
		highlightSessionId: video.highlightSessionId ?? undefined,
		highlightNote: video.highlightNote ?? undefined,
		highlightedAt: video.highlightedAt ?? undefined,
		highlightedByUid: video.highlightedByUid ?? undefined,
		highlightCommentCount: video.highlightCommentCount ?? 0,
		pendingRevision: status ? { ...proposed, status, reason, submittedAt } : undefined,
		hasPendingRevision: status === 'pending' || videoPart.some(part => part.pendingAssetStatus === 'pending' || Boolean(part.pendingTitle)),
		hasRejectedRevision: status === 'rejected' || videoPart.some(part => part.pendingAssetStatus === 'rejected'),
		pendingPartCount: videoPart.filter(part => part.reviewStatus === 'pending').length,
		rejectedPartCount: videoPart.filter(part => part.reviewStatus === 'rejected').length,
		hasFailedReviewAsset: assetState === 'failed',
		assetState,
		metadataDiff,
		videoPart,
	}
}

const adminVideo = (video: ReviewVideo, assets: Map<string, Asset>) => ({
	videoId: video.videoId, title: video.title, image: video.image, description: video.description,
	coverAssetId: video.coverAssetId ?? null, submittedAt: video.pendingRevision?.submittedAt,
	videoTagList: video.videoTagList, videoCategory: video.videoCategory, copyright: video.copyright,
	originalAuthor: video.originalAuthor, originalLink: video.originalLink, pushToFeed: video.pushToFeed,
	ensureOriginal: video.ensureOriginal, uploadDate: video.uploadDate, publishedAt: video.publishedAt,
	editDateTime: video.editDateTime, uploaderId: video.uploaderId,
	...describeReviewVideo(video, assets),
})

const readUploaders = async (uids: number[]) => {
	if (!uids.length) { return new Map<number, { uid: number; userNickname?: string; username?: string; avatar?: string }>() }
	const rows = await selectDataFromMongoDB<InferSchemaType<typeof UserInfoSchema.schemaInstance>>(
		{ uid: { $in: [...new Set(uids)] } }, { uid: 1, userNickname: 1, username: 1, avatar: 1 },
		UserInfoSchema.schemaInstance, UserInfoSchema.collectionName, { readPreference: 'primary' },
	)
	return new Map(rows.result?.map(({ uid, userNickname, username, avatar }) => [uid, { uid, userNickname, username, avatar }]))
}

const videoPermissions = (video: ReviewVideo, actor: ReviewActor, permissions: ReviewPermissions, claimAdmin?: string): ReviewPermissions => {
	const otherClaim = Boolean(claimAdmin && claimAdmin !== actor.uuid)
	const own = video.uploaderUUID === actor.uuid
	const actionable = !video.isLocked && hasReviewTargets(video)
	return {
		...permissions,
		decide: permissions.decide && actionable && !own && !otherClaim,
		lock: permissions.lock && !video.isLocked,
		unlock: permissions.unlock && video.isLocked === true,
		highlight: permissions.highlight && actionable && !own && !video.isHighlighted && (!otherClaim || permissions.forceHighlight),
		unhighlight: !!video.isHighlighted && (permissions.unhighlight || video.highlightedByUUID === actor.uuid),
		comment: permissions.comment && actionable && !own && !!video.isHighlighted,
	}
}

/** 查询管理列表或高亮列表及表态计数。 @param actor 审核员 @param filter 查询过滤 @param highlighted 是否为高亮列表 @param permissions 基础权限 @returns 稿件分页 */
export const listReviewVideos = async (actor: ReviewActor, filter: AdminFilter, highlighted: boolean, permissions: ReviewPermissions) => {
	const query: FilterQuery<ReviewVideo> = { deletedAt: null }
	if (filter.videoId) { query.videoId = filter.videoId }
	if (filter.uploaderId) { query.uploaderId = filter.uploaderId }
	if (filter.videoCategory) { query.videoCategory = filter.videoCategory }
	if (filter.keyword) {
		const literal = filter.keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
		query.title = new RegExp(literal, 'i')
	}
	if (highlighted) { query.isHighlighted = true }
	const order = highlighted ? { highlightedAt: -1 as const, videoId: -1 as const } : { editDateTime: -1 as const, videoId: -1 as const }
	const status = filter.status
	if (status === 'locked') { query.isLocked = true }
	if (status === 'highlighted') { query.isHighlighted = true }
	if (status === 'pending' || status === 'waiting' || status === 'failed' || status === 'transcode_failed') { query.$and = [reviewTasksFilter] }
	if (status === 'approved') { query.$and = [{ pendingReview: { $ne: true }, $or: [{ reviewStatus: 'approved' }, { reviewStatus: null }] }] }
	if (status === 'rejected') { query.reviewStatus = 'rejected' }
	if (status === 'revision_pending' || status === 'pending_revision') {
		query.$or = [{ 'pendingRevision.status': 'pending' }, { 'videoPart.pendingAssetStatus': 'pending' }]
	}
	const desiredAssetState = status === 'waiting' ? 'waiting'
		: status === 'failed' || status === 'transcode_failed' ? 'failed' : undefined
	let total = 0
	const shown: { row: ReviewVideo; data: ReturnType<typeof adminVideo> }[] = []
	if (desiredAssetState) {
		// 转码状态由素材集合实时决定，仅保存所需页，避免在内存加载所有等待稿件。
		const pageSize = 100
		const offset = (filter.page - 1) * filter.pageSize
		let before: number | undefined
		do {
			const boundary = before === undefined ? {} : { videoId: { $lt: before } }
			const rows = await reviewRead(VideoSchema, { $and: [query, boundary] }, undefined, { videoId: -1 }, { page: 1, pageSize })
			const assets = await readReviewAssets(rows)
			for (const row of rows) {
				if (getReviewReadiness(row, assets) !== desiredAssetState) { continue }
				if (total >= offset && shown.length < filter.pageSize) { shown.push({ row, data: adminVideo(row, assets) }) }
				total++
			}
			if (rows.length < pageSize) { break }
			before = rows[rows.length - 1].videoId
		} while (true)
	} else {
		const [rows, count] = await Promise.all([
			reviewRead(VideoSchema, query, undefined, order, filter),
			countDataFromMongoDB(query, VideoSchema.schemaInstance, VideoSchema.collectionName, { readPreference: 'primary' }),
		])
		const assets = await readReviewAssets(rows)
		shown.push(...rows.map(row => ({ row, data: adminVideo(row, assets) })))
		total = count.result ?? 0
	}
	const comments = highlighted && shown.length
		? await reviewRead(VideoHighlightCommentSchema, { highlightSessionId: { $in: shown.map(({ row }) => row.highlightSessionId) } })
		: []
	const [claims, uploaders] = await Promise.all([
		Promise.all(shown.map(({ row }) => findReviewClaim({ videoId: row.videoId }, Date.now()))),
		readUploaders(shown.map(({ row }) => row.uploaderId)),
	])
	const videos = shown.map(({ row, data }, index) => {
		const stanceCounts = { approve: 0, reject: 0, lock: 0, neutral: 0 }
		for (const comment of comments) {
			if (comment.highlightSessionId === row.highlightSessionId) { stanceCounts[comment.stance]++ }
		}
		return { ...data, uploader: uploaders.get(row.uploaderId), stanceCounts, permissions: videoPermissions(row, actor, permissions, claims[index]?.adminUUID) }
	})
	return { success: true, videos, total, page: filter.page, pageSize: filter.pageSize }
}

/** 获取稿件详情、当前轮次、审计和可执行操作。 @param actor 审核员 @param videoId 稿件 KVID @param permissions 基础权限 @param canDecideHighlight 高亮决策权限 @param historyPage 历史页 @param commentPage 讨论页 @param sessionId 指定轮次 @returns 审核详情 */
export const getReviewVideoDetail = async (actor: ReviewActor, videoId: number, permissions: ReviewPermissions, canDecideHighlight: boolean, historyPage: number, commentPage: number, sessionId?: string) => {
	const video = await readReviewVideo(videoId)
	const serverTime = Date.now()
	const commentQuery = { videoId, ...(sessionId ? { highlightSessionId: sessionId } : {}) }
	const [assets, active, logs, comments, reasonTemplates, totalLogs, totalComments, uploaders] = await Promise.all([
		readReviewAssets([video]),
		findReviewClaim({ videoId }, serverTime),
		reviewRead(VideoReviewLogSchema, { videoId }, undefined, { createdAt: -1 }, { page: historyPage, pageSize: 20 }),
		reviewRead(VideoHighlightCommentSchema, commentQuery, undefined, { createdAt: -1 }, { page: commentPage, pageSize: 20 }),
		reviewRead(ReviewReasonTemplateSchema, { enabled: true }),
		countDataFromMongoDB({ videoId }, VideoReviewLogSchema.schemaInstance, VideoReviewLogSchema.collectionName, { readPreference: 'primary' }),
		countDataFromMongoDB(commentQuery, VideoHighlightCommentSchema.schemaInstance, VideoHighlightCommentSchema.collectionName, { readPreference: 'primary' }),
		readUploaders([video.uploaderId]),
	])
	const claim = active?.adminUUID === actor.uuid && active
		? { claimId: active.claimId, videoId, claimedAt: active.claimedAt, expiresAt: active.expiresAt, maxExpiresAt: active.maxExpiresAt }
		: undefined
	const can = videoPermissions(video, actor, permissions, active?.adminUUID)
	if (video.isHighlighted && !canDecideHighlight) { can.decide = false }
	return {
		success: true, video: { ...adminVideo(video, assets), uploader: uploaders.get(video.uploaderId) }, claim,
		currentClaimHeldByOther: Boolean(active && active.adminUUID !== actor.uuid),
		isOwnVideo: video.uploaderUUID === actor.uuid,
		targets: getReviewTargets(video), serverTime, permissions: can,
		logs: logs.map(({ operatorUUID: _uuid, claimId, ...row }) => ({ ...row, ...(claim?.claimId === claimId ? { claimId } : {}) })),
		comments: comments.map(({ authorUUID: _uuid, ...row }) => row),
		totalLogs: totalLogs.result ?? 0, totalComments: totalComments.result ?? 0,
		reasonTemplates: reasonTemplates.map(({ code, texts }) => ({ code, texts })),
	}
}

/** 提交锁定、高亮或删稿操作并按需结束现有任务。 @param actor 操作者 @param action 动作 @param body 操作请求 @param permissions 额外权限 @returns 新版本 */
export const moderateReviewVideo = async (actor: ReviewActor, action: ReviewModeration, body: ReviewContext & { reason?: string; note?: string }, permissions: Pick<ReviewPermissions, 'forceHighlight' | 'unhighlight'>): Promise<ReviewSuccess> =>
	runReviewMutation(actor, action, body, async session => {
		const video = await readReviewVideo(body.videoId, session)
		const version = (video.reviewVersion ?? 1) + 1
		const now = Date.now()
		const claim = await findReviewClaim({ videoId: video.videoId }, now, session)
		if (action === 'deleteSelf' || action === 'highlight') {
			checkReviewActor(video, actor, action === 'deleteSelf')
		}
		if (action === 'highlight' || action === 'unhighlight' || action === 'deleteSelf' || action === 'lock') {
			checkReviewUnlocked(video)
		}
		checkReviewVersion(video, body)
		const set: Record<string, unknown> = { reviewVersion: version }
		switch (action) {
			case 'lock':
				if (!body.reason?.trim()) { throw new VideoReviewError('INVALID_REASON', '请输入锁定理由', 400) }
				Object.assign(set, closedHighlight, { isLocked: true, lockReason: body.reason.trim(), lockedAt: now, lockedByUUID: actor.uuid })
				break
			case 'unlock':
				if (!video.isLocked) { throw new VideoReviewError('NOT_LOCKED', '稿件未锁定') }
				Object.assign(set, { isLocked: false, lockReason: null, lockedAt: null, lockedByUUID: null })
				break
			case 'highlight':
				if (!body.note?.trim()) { throw new VideoReviewError('INVALID_REASON', '请输入高亮说明', 400) }
				if (video.isHighlighted || !hasReviewTargets(video)) { throw new VideoReviewError('NO_REVIEW_TASK', '该稿件无法发起高亮') }
				if (claim && claim.adminUUID !== actor.uuid && !permissions.forceHighlight) {
					throw new VideoReviewError('CLAIM_HELD', '稿件已被其他审核员领取')
				}
				if (body.claimId && claim?.claimId !== body.claimId) { throw new VideoReviewError('CLAIM_EXPIRED', '任务租约已结束') }
				Object.assign(set, {
					isHighlighted: true, highlightSessionId: randomUUID(), highlightNote: body.note.trim(),
					highlightedAt: now, highlightedByUUID: actor.uuid, highlightedByUid: actor.uid, highlightCommentCount: 0,
				})
				break
			case 'unhighlight':
				if (video.highlightSessionId !== body.highlightSessionId || !video.isHighlighted) {
					throw new VideoReviewError('HIGHLIGHT_CLOSED', '高亮轮次已变更或结束')
				}
				if (video.highlightedByUUID !== actor.uuid && !permissions.unhighlight) {
					throw new VideoReviewError('FORBIDDEN', '没有取消高亮的权限', 403)
				}
				Object.assign(set, closedHighlight)
				break
			case 'delete':
			case 'deleteSelf':
				Object.assign(set, closedHighlight, { deletedAt: now })
				break
			default:
				throw new VideoReviewError('INVALID_REQUEST', '未知管理操作', 400)
		}
		const conditions = action === 'deleteSelf' ? { uploaderUUID: actor.uuid, isLocked: { $ne: true } } : {}
		const updated = await writeReviewVideo(video, { $set: set, $unset: { claimedUntil: '' } }, session, conditions)
		await consumeReviewClaim(video.videoId, session)
		await logVideoReview(updated, actor, action, session, {
			claimId: claim?.claimId, highlightSessionId: action === 'highlight' ? updated.highlightSessionId : video.highlightSessionId, requestId: body.requestId,
			reason: body.reason || body.note ? { reasonDetail: body.reason ?? body.note } : undefined,
			highlightDurationMs: video.isHighlighted && !updated.isHighlighted && video.highlightedAt ? now - video.highlightedAt : undefined,
		})
		if (action === 'delete' || action === 'deleteSelf') { await markRetiredReviewAssets(video, updated, session) }
		if (action === 'lock' || action === 'unlock' || action === 'delete' || action === 'deleteSelf') {
			await enqueueVideoSearchSync(video.videoId, version, session)
		}
		return { success: true, videoId: video.videoId, reviewVersion: version }
	})

/** 在事务内为当前高亮轮次提交意见。 @param actor 审核员 @param body 意见请求 @returns 提交结果 */
export const commentReviewVideo = async (actor: ReviewActor, body: ReviewContext & { content: string; stance: HighlightStance }): Promise<ReviewSuccess> =>
	runReviewMutation(actor, 'highlightComment', body, async session => {
		const video = await readReviewVideo(body.videoId, session)
		checkReviewActor(video, actor, false)
		checkReviewUnlocked(video)
		if (!video.isHighlighted || !body.highlightSessionId || video.highlightSessionId !== body.highlightSessionId) {
			throw new VideoReviewError('HIGHLIGHT_CLOSED', '高亮轮次已变更或结束')
		}
		checkReviewVersion(video, body)
		await writeReviewVideo(video, { $inc: { highlightCommentCount: 1 } }, session, { highlightSessionId: body.highlightSessionId })
		await reviewInsert(VideoHighlightCommentSchema, {
			videoId: video.videoId, highlightSessionId: body.highlightSessionId, authorUUID: actor.uuid, authorUid: actor.uid,
			stance: body.stance, content: body.content, createdAt: Date.now(),
		}, session)
		return { success: true, videoId: video.videoId, reviewVersion: body.reviewVersion }
	})

/** 仅在校验稿件、分 P、素材槽位及版本后签发非公开预览。 @param actor 操作者 @param body 分 P 槽位 @param scope 预览权限来源 @returns 播放链接及截止时间 */
export const previewReviewVideo = async (actor: ReviewActor, body: PreviewRequest, scope: 'admin' | 'owner'): Promise<{ success: true; link: string; expiresAt?: number; format: 'dash' | 'mp4' }> => {
	const video = await readReviewVideo(body.videoId)
	checkReviewVersion(video, body)
	const part = video.videoPart.find(item => reviewPartId(item) === body.partId)
	if (!part) { throw new VideoReviewError('PART_MISSING', '分 P 不存在', 404) }
	if (scope === 'owner') {
		checkReviewActor(video, actor, true)
		checkReviewUnlocked(video)
		if (body.slot === 'current' && isVideoPublic(video) && isPartPublic(part)) {
			throw new VideoReviewError('FORBIDDEN', '公开素材请使用公开视频地址', 403)
		}
	}
	const assetId = body.slot === 'pending' ? part.pendingAssetId : part.assetId
	if (assetId) {
		const preview = await getPrivateVideoAssetPreviewService(assetId, { ...body, scope })
		if (preview) { return { success: true, ...preview, format: 'dash' } }
	} else if (body.slot === 'current') {
		const link = getLegacyVideoPartLink(part.link)
		if (link) { return { success: true, link, format: 'mp4' } }
	}
	const asset = (await readReviewAssets([video])).get(assetId ?? '')
	if (asset && (asset.reclaimStartedAt || (asset.reclaimAfter ?? Infinity) <= Date.now() + 1000)) {
		throw new VideoReviewError('ASSET_RECLAIMED', '素材保留期已结束，请刷新稿件查看当前素材', 410)
	}
	throw new VideoReviewError(asset?.state === 'failed' ? 'TRANSCODE_FAILED' : 'ASSET_NOT_READY', '素材暂不可播放')
}

