import { randomInt, randomUUID } from 'node:crypto'
import { ClientSession, FilterQuery } from 'mongoose'
import { getTencentCdnUrlTtlSeconds } from '../common/TencentCdnTool.js'
import { deleteOneDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, updateManyWithOperators4MongoDB } from '../dbPool/DbClusterPool.js'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import { ReviewReason, ReviewReasonTemplateSchema, VideoReviewClaim, VideoReviewClaimSchema } from '../dbPool/schema/VideoReviewSchema.js'
import { ReviewVideo, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { getReviewStatus, isPartPublic, reviewStateFields } from './ReviewStateService.js'
import { enqueueVideoSearchSync } from './VideoSearchSyncService.js'
import { Asset, ReviewActor, ReviewContext, ReviewRequestIdentity, VideoReviewError, checkReviewActor, checkReviewUnlocked, checkReviewVersion, closedHighlight, consumeReviewClaim, findReviewClaim, getReviewReadiness, getReviewTargets, hasReviewTargets, logVideoReview, readReviewAssets, readReviewVideo, reviewInsert, reviewPartId, reviewRead, reviewTasksFilter, runReviewMutation, writeReviewVideo } from './VideoReviewStore.js'
import { isRetiredCosVideoAsset, r2VideoAssetStorageFilter, r2VideoStorageFilter, VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { VIDEO_JOB_CANCELLED, VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'

const claimLength = 30 * 60_000
const claimLimit = 2 * 60 * 60_000
const purgeDelay = 7 * 86_400_000

export type ReviewDecision = {
	target: string;
	result: 'approve' | 'reject';
	reasonCodes?: string[];
	reasonDetail?: string;
}

type ReviewDecisionRequest = ReviewContext & { decisions?: ReviewDecision[]; approveAll?: boolean }
type ActiveClaim = Pick<VideoReviewClaim, 'claimId' | 'videoId' | 'claimedAt' | 'expiresAt' | 'maxExpiresAt'>
type ResolvedDecision = Pick<ReviewDecision, 'target' | 'result'> & { reason?: ReviewReason }

const claimResponse = ({ claimId, videoId, claimedAt, expiresAt, maxExpiresAt }: VideoReviewClaim): ActiveClaim =>
	({ claimId, videoId, claimedAt, expiresAt, maxExpiresAt })

const clearRejection = {
	rejectReasonCodes: null, rejectReasonSnapshot: null, rejectReasonDetail: null, rejectedAt: null, rejectedByUUID: null,
}

const rejection = (reason: ReviewReason | undefined, actor: ReviewActor, time: number) => ({
	rejectReasonCodes: reason?.reasonCodes ?? null,
	rejectReasonSnapshot: reason?.reasonSnapshot ?? null,
	rejectReasonDetail: reason?.reasonDetail ?? null,
	rejectedAt: time,
	rejectedByUUID: actor.uuid,
})

const cleanupExpiredClaim = async (query: FilterQuery<VideoReviewClaim>, now: number, session: ClientSession): Promise<void> => {
	const [claim] = await reviewRead(VideoReviewClaimSchema, { ...query, expiresAt: { $lte: now } }, session)
	if (!claim) { return }
	const result = await deleteOneDataFromMongoDB(
		{ claimId: claim.claimId, expiresAt: { $lte: now } },
		VideoReviewClaimSchema.schemaInstance, VideoReviewClaimSchema.collectionName, { session, preserveError: true },
	)
	if (result.result?.deletedCount) {
		const [video] = await reviewRead(VideoSchema, { videoId: claim.videoId }, session)
		if (video && (video.deletedAt ?? undefined) === undefined) {
			await writeReviewVideo(video, { $unset: { claimedUntil: '' } }, session)
			await logVideoReview(video, { uuid: claim.adminUUID }, 'claimExpired', session, { claimId: claim.claimId })
		}
	}
}

const poolCandidates = async (actor: ReviewActor, now: number, sample = false) => {
	const query = {
		$and: [reviewTasksFilter, { reviewVersion: { $gte: 1 }, isLocked: { $ne: true }, uploaderUUID: { $ne: actor.uuid } }, {
			$or: [{ isHighlighted: true }, { claimedUntil: null }, { claimedUntil: { $lte: now } }],
		}],
	}
	const pageSize = 100
	let after = 0
	let selected: ReviewVideo | undefined
	let unskippedVideo: ReviewVideo | undefined
	let unskipped = 0
	let available = 0
	let highlighted = 0
	let waiting = 0
	let failed = 0
	do {
		const rows = await reviewRead(VideoSchema, { ...query, videoId: { $gt: after } }, undefined, { videoId: 1 }, { page: 1, pageSize })
		const assets = await readReviewAssets(rows)
		for (const video of rows) {
			if (!hasReviewTargets(video)) { continue }
			if (video.isHighlighted) {
				highlighted++
			}
			const state = getReviewReadiness(video, assets)
			if (state === 'ready') {
				if (video.isHighlighted) { continue }
				available++
				if (sample && randomInt(available) === 0) { selected = video }
				if (sample && !video.reviewSkippedBy?.includes(actor.uuid)) {
					unskipped++
					if (randomInt(unskipped) === 0) { unskippedVideo = video }
				}
			} else if (state === 'failed') {
				failed++
			} else {
				waiting++
			}
		}
		if (rows.length < pageSize) { break }
		after = rows[rows.length - 1].videoId
	} while (true)
	return { selected: unskippedVideo ?? selected, available, highlighted, waiting, failed }
}

/** 返回按当前操作者计算的待审池统计和有效任务。 @param actor 审核员 @returns 池统计 */
export const getReviewPoolStatus = async (actor: ReviewActor): Promise<{ success: true; available: number; highlighted: number; waiting: number; failed: number; claim?: ActiveClaim; serverTime: number }> => {
	const serverTime = Date.now()
	const [pool, claim] = await Promise.all([
		poolCandidates(actor, serverTime), findReviewClaim({ adminUUID: actor.uuid }, serverTime),
	])
	return { success: true, available: pool.available, highlighted: pool.highlighted, waiting: pool.waiting, failed: pool.failed, claim: claim && claimResponse(claim), serverTime }
}

/** 随机领取可审稿件或恢复已有任务。 @param actor 审核员 @param body 幂等请求 @returns 有效租约 */
export const claimReviewVideo = async (actor: ReviewActor, body: ReviewRequestIdentity): Promise<{ success: true; claim: ActiveClaim; serverTime: number }> => {
	for (let attempt = 0; attempt < 3; attempt++) {
		const priorClaim = await findReviewClaim({ adminUUID: actor.uuid }, Date.now())
		const selected = priorClaim ? undefined : (await poolCandidates(actor, Date.now(), true)).selected
		try {
			// 提前移除逾期唯一键占位；在同一事务中删除后重用唯一键可能产生暂时冲突。
			const now = Date.now()
			const expiredQuery = selected
				? { $or: [{ adminUUID: actor.uuid }, { videoId: selected.videoId }] }
				: { adminUUID: actor.uuid }
			const expired = await reviewRead(VideoReviewClaimSchema, { ...expiredQuery, expiresAt: { $lte: now } })
			for (const claim of expired) {
				await withMongoDBTransaction(session => cleanupExpiredClaim({ claimId: claim.claimId }, now, session), { readPreference: 'primary' })
			}
			return await claimCandidate(actor, body, selected, Boolean(priorClaim))
		} catch (error) {
			if (!(error instanceof VideoReviewError && error.code === 'CANDIDATE_CHANGED')) { throw error }
		}
	}
	throw new VideoReviewError('POOL_EMPTY', '暂无可领取稿件，请重新抽取', 404)
}

const claimCandidate = (actor: ReviewActor, body: ReviewRequestIdentity, selected: ReviewVideo | undefined, hadClaim: boolean) =>
	runReviewMutation(actor, 'claim', body, async session => {
		const now = Date.now()
		const existing = await findReviewClaim({ adminUUID: actor.uuid }, now, session)
		if (existing) { return { success: true as const, claim: claimResponse(existing), serverTime: now } }
		if (!selected) {
			if (hadClaim) { throw new VideoReviewError('CANDIDATE_CHANGED', '原有租约已结束') }
			throw new VideoReviewError('POOL_EMPTY', '暂无可领取稿件', 404)
		}
		const expired = await reviewRead(VideoReviewClaimSchema, {
			$or: [{ adminUUID: actor.uuid }, { videoId: selected.videoId }],
			expiresAt: { $lte: now },
		}, session)
		if (expired.length) { throw new VideoReviewError('CANDIDATE_CHANGED', '所选租约已到期') }
		const [video] = await reviewRead(VideoSchema, { videoId: selected.videoId, deletedAt: null }, session)
		// 抽样在事务外进行，锁定、归属、现行租约和播放就绪均以事务中的结果为准。
		if (!video || video.uploaderUUID === actor.uuid || video.isLocked || video.isHighlighted || !hasReviewTargets(video) ||
			await findReviewClaim({ videoId: selected.videoId }, now, session) ||
			getReviewReadiness(video, await readReviewAssets([video], session)) !== 'ready') {
			throw new VideoReviewError('CANDIDATE_CHANGED', '所选稿件已变化')
		}
		const claim: VideoReviewClaim = {
			claimId: randomUUID(), adminUUID: actor.uuid, videoId: video.videoId, claimedAt: now,
			expiresAt: now + claimLength, maxExpiresAt: now + claimLimit, purgeAt: new Date(now + claimLimit + purgeDelay),
		}
		await writeReviewVideo(video, { $set: { claimedUntil: claim.expiresAt } }, session)
		await reviewInsert(VideoReviewClaimSchema, claim, session)
		await logVideoReview(video, actor, 'claim', session, { claimId: claim.claimId, requestId: body.requestId })
		return { success: true as const, claim: claimResponse(claim), serverTime: now }
	})

/** 续租本人仍有效的任务。 @param actor 审核员 @param body 租约请求 @returns 更新后的租约 */
export const renewReviewClaim = async (actor: ReviewActor, body: ReviewRequestIdentity & { claimId: string }): Promise<{ success: true; claim: ActiveClaim; serverTime: number }> =>
	runReviewMutation(actor, 'renew', body, async session => {
		const now = Date.now()
		const claim = await findReviewClaim({ adminUUID: actor.uuid, claimId: body.claimId }, now, session)
		if (!claim) { throw new VideoReviewError('CLAIM_EXPIRED', '任务租约已结束') }
		const expiresAt = Math.min(now + claimLength, claim.maxExpiresAt)
		if (claim.expiresAt >= claim.maxExpiresAt || expiresAt <= now) {
			throw new VideoReviewError('CLAIM_LIMIT', '已达到两小时续租上限')
		}
		const updated = await findOneAndUpdateWithOperators4MongoDB(
			{ claimId: claim.claimId, adminUUID: actor.uuid, expiresAt: { $gt: now } },
			{ $set: { expiresAt } }, VideoReviewClaimSchema.schemaInstance, VideoReviewClaimSchema.collectionName,
			{ session, preserveError: true },
		)
		if (!updated.result) { throw new VideoReviewError('CLAIM_EXPIRED', '任务租约已结束') }
		const video = await readReviewVideo(claim.videoId, session)
		await writeReviewVideo(video, { $set: { claimedUntil: expiresAt } }, session)
		return { success: true, claim: claimResponse(updated.result), serverTime: now }
	})

/** 释放本人任务并记录跳过。 @param actor 审核员 @param body 租约请求 @returns 释放结果 */
export const releaseReviewClaim = async (actor: ReviewActor, body: ReviewRequestIdentity & { claimId: string }): Promise<{ success: true }> =>
	runReviewMutation(actor, 'release', body, async session => {
		const claim = await findReviewClaim({ adminUUID: actor.uuid, claimId: body.claimId }, Date.now(), session)
		if (!claim) { throw new VideoReviewError('CLAIM_EXPIRED', '任务租约已结束') }
		const video = await readReviewVideo(claim.videoId, session)
		const reviewSkippedBy = [...(video.reviewSkippedBy ?? []).filter(item => item !== actor.uuid), actor.uuid].slice(-50)
		await writeReviewVideo(video, { $set: { reviewSkippedBy }, $unset: { claimedUntil: '' } }, session)
		await consumeReviewClaim(video.videoId, session)
		await logVideoReview(video, actor, 'release', session, { claimId: claim.claimId, requestId: body.requestId })
		return { success: true }
	})

const prepareDecisionReasons = async (decisions: ReviewDecision[], session: ClientSession): Promise<ResolvedDecision[]> => {
	const codes = [...new Set(decisions.flatMap(decision => decision.reasonCodes ?? []))]
	const templates = codes.length ? await reviewRead(ReviewReasonTemplateSchema, { code: { $in: codes }, enabled: true }, session) : []
	const templatesByCode = new Map(templates.map(template => [template.code, template.texts]))
	return decisions.map(decision => {
		if (decision.result === 'approve') { return { target: decision.target, result: decision.result } }
		const reasonCodes = [...new Set(decision.reasonCodes ?? [])]
		const reasonDetail = decision.reasonDetail
		if (reasonCodes.some(code => !templatesByCode.has(code)) || (!reasonCodes.length && !reasonDetail?.trim())) {
			throw new VideoReviewError('INVALID_REASON', '打回必须包含启用的理由或非空说明', 400)
		}
		return {
			target: decision.target, result: decision.result,
			reason: { reasonCodes, reasonDetail, reasonSnapshot: Object.fromEntries(reasonCodes.map(code => [code, templatesByCode.get(code)])) },
		}
	})
}

/** 退役不再被稿件引用的素材，并在同一事务中取消分档转码。 @param before 修改前稿件 @param after 修改后稿件 @param session 事务 @returns 标记完成 */
export const markRetiredReviewAssets = async (before: ReviewVideo, after: ReviewVideo, session: ClientSession): Promise<void> => {
	const refs = (video: ReviewVideo, includeRejected = false) => (video.deletedAt ?? undefined) !== undefined ? [] : [
		video.coverAssetId,
		includeRejected || video.pendingRevision?.status === 'pending' ? video.pendingRevision?.coverAssetId : undefined,
		...video.videoPart.flatMap(part => [part.assetId, includeRejected || part.pendingAssetStatus === 'pending' ? part.pendingAssetId : undefined]),
	].filter((id): id is string => Boolean(id))
	const remaining = new Set(refs(after))
	const remainingIncludingRejected = new Set(refs(after, true))
	const activeBefore = new Set(refs(before))
	const now = Date.now()
	const reclaimAfter = now + Math.max(purgeDelay, getTencentCdnUrlTtlSeconds() * 1000)
	const options = { session, preserveError: true }
	for (const assetId of new Set(refs(before, true))) {
		if (remaining.has(assetId)) { continue }
		if (!activeBefore.has(assetId) && remainingIncludingRejected.has(assetId)) { continue }
		const [asset] = await reviewRead(VideoAssetSchema, {
			assetId, ownerUUID: before.uploaderUUID, boundVideoId: { $in: [before.videoId, null] },
		}, session)
		if (!asset || isRetiredCosVideoAsset(asset)) { continue }
		// 同一个封面可能仍由别的稿件使用。该稿件最后撤下封面时要重新计算保留期。
		const deadline = activeBefore.has(assetId) ? Math.max(asset.reclaimAfter ?? 0, reclaimAfter) : asset.reclaimAfter ?? reclaimAfter
		await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{ assetId, ...(asset.kind === 'video' ? r2VideoAssetStorageFilter : {}) },
			{ $set: { reclaimAfter: deadline }, $unset: { boundVideoId: '' } },
			VideoAssetSchema.schemaInstance, VideoAssetSchema.collectionName, options,
		)
		if (asset.kind === 'video') {
			await updateManyWithOperators4MongoDB(
				{ assetId, ...r2VideoStorageFilter, $or: [{ state: { $in: ['queued', 'processing'] } }, { state: 'failed', retryAt: { $ne: null } }] },
				{
					$set: { state: 'failed', error: { code: VIDEO_JOB_CANCELLED, retryable: false }, updatedAt: now },
					$unset: { leaseId: 1, leaseUntil: 1, retryAt: 1, resultDigest: 1, outputCleanupAfter: 1 },
				},
				VideoAssetJobSchema.schemaInstance, VideoAssetJobSchema.collectionName, options,
			)
		}
	}
}

/** 按实测时长合计可公开分 P，历史无时长时保留原有值。 @param video 稿件 @param assets 相关素材 @returns 毫秒时长 */
export const getPublishedDuration = (video: ReviewVideo, assets: Map<string, Asset>): number => {
	const durations = video.videoPart.filter(isPartPublic).map(part => assets.get(part.assetId ?? '')?.durationMs ?? 0)
	return durations.length && durations.every(duration => duration > 0)
		? durations.reduce((total, duration) => total + duration, 0)
		: video.duration
}

/** 用审核员实际看到的版本、租约及轮次完成决策。 @param actor 审核员 @param body 决策请求 @param canDecideHighlight 高亮决策权限 @returns 提交后的版本 */
export const decideReviewVideo = async (actor: ReviewActor, body: ReviewDecisionRequest, canDecideHighlight: boolean): Promise<{ success: true; videoId: number; reviewVersion: number }> =>
	runReviewMutation(actor, 'decide', body, async session => {
		const now = Date.now()
		const video = await readReviewVideo(body.videoId, session)
		checkReviewActor(video, actor, false)
		checkReviewUnlocked(video)
		checkReviewVersion(video, body)
		const claim = await findReviewClaim({ videoId: video.videoId }, now, session)
		if (body.highlightSessionId || video.isHighlighted) {
			if (!video.isHighlighted || !body.highlightSessionId || body.highlightSessionId !== video.highlightSessionId) {
				throw new VideoReviewError('HIGHLIGHT_CLOSED', '高亮轮次已变更或结束')
			}
			if (!canDecideHighlight) { throw new VideoReviewError('FORBIDDEN', '没有高亮决策权限', 403) }
		}
		if (body.claimId && (claim?.claimId !== body.claimId || claim.adminUUID !== actor.uuid)) {
			throw new VideoReviewError('CLAIM_EXPIRED', '任务租约已结束')
		}
		if (claim && claim.adminUUID !== actor.uuid) {
			throw new VideoReviewError('CLAIM_HELD', '稿件已被其他审核员领取')
		}
		if (claim && !body.claimId) {
			throw new VideoReviewError('CLAIM_EXPIRED', '缺少当前任务的租约，请重新加载')
		}
		const newVideo = getReviewStatus(video) === 'pending'
		const targets = getReviewTargets(video)
		const expected = [
			...(targets.metadata ? ['metadata'] : []),
			...targets.targetPartIds.map(id => `part:${id}`),
			...targets.partSourceIds.map(id => `partSource:${id}`),
			...targets.partTitleIds.map(id => `partTitle:${id}`),
		]
		if (!expected.length) { throw new VideoReviewError('NO_REVIEW_TASK', '稿件无当前待审目标') }
		const requested: ReviewDecision[] = body.approveAll
			? expected.map(target => ({ target, result: 'approve' }))
			: body.decisions ?? []
		const byTarget = new Map(requested.map(item => [item.target, item]))
		const whole = byTarget.get('video')
		const wholeOnly = requested.length === 1 && whole?.result === 'reject' && newVideo
		if (byTarget.size !== requested.length || (whole && (!newVideo || whole.result !== 'reject')) ||
			(!wholeOnly && (byTarget.size !== expected.length + (whole ? 1 : 0) || expected.some(target => !byTarget.has(target))))) {
			throw new VideoReviewError('TARGETS_MISMATCH', '决策必须覆盖当前审核目标', 400)
		}
		const assets = await readReviewAssets([video], session)
		const readiness = getReviewReadiness(video, assets)
		if (readiness !== 'ready') {
			throw new VideoReviewError(readiness === 'failed' ? 'TRANSCODE_FAILED' : 'ASSET_NOT_READY', '待审素材无法播放')
		}
		const decisions = await prepareDecisionReasons(requested, session)
		const resolved = new Map(decisions.map(item => [item.target, item]))
		const hasRejection = decisions.some(item => item.result === 'reject')
		const videoPart = video.videoPart.map(part => {
			const partId = reviewPartId(part)
			const decision = resolved.get(`part:${partId}`)
			const source = resolved.get(`partSource:${partId}`)
			const title = resolved.get(`partTitle:${partId}`)
			if (decision) {
				// 整稿打回时保持 P 待审，仅记录明确指定的 P 理由。
				const status = whole ? 'pending' : decision.result === 'approve' ? 'approved' : 'rejected'
				return {
					...part, ...reviewStateFields(status),
					...(decision.result === 'reject' ? rejection(decision.reason ?? undefined, actor, now) : clearRejection),
				}
			}
			if (whole) {
				return { ...part, ...reviewStateFields('pending') }
			}
			const sourceChange = source?.result === 'approve'
				? { assetId: part.pendingAssetId, link: null, pendingAssetId: null, pendingAssetStatus: null, pendingAssetReason: null }
				: source?.result === 'reject' ? { pendingAssetStatus: 'rejected' as const, pendingAssetReason: source.reason } : {}
			const titleChange = title ? {
				pendingTitle: null,
				...(title.result === 'approve' && part.pendingTitle ? { videoPartTitle: part.pendingTitle } : {}),
			} : {}
			return { ...part, ...sourceChange, ...titleChange }
		})
		const version = (video.reviewVersion ?? 1) + 1
		const changes = {
			...closedHighlight, reviewVersion: version, videoPart, reviewSkippedBy: [], editDateTime: now,
		}
		const update: Record<string, unknown> = { ...changes }
		if (newVideo) {
			Object.assign(update, reviewStateFields(hasRejection ? 'rejected' : 'approved'))
			Object.assign(update, whole ? rejection(resolved.get('video')?.reason ?? undefined, actor, now) : clearRejection)
			if (!hasRejection) { update.publishedAt = now }
		}
		const metadata = resolved.get('metadata')
		if (metadata && video.pendingRevision) {
			const { status: _status, reason: _reason, submittedAt: _submittedAt, ...live } = video.pendingRevision
			if (metadata.result === 'approve') {
				Object.assign(update, {
					...live, pendingRevision: null, coverAssetId: live.coverAssetId ?? null,
					originalAuthor: live.originalAuthor ?? null, originalLink: live.originalLink ?? null, description: live.description ?? null,
				})
			} else {
				update.pendingRevision = { ...video.pendingRevision, status: 'rejected', reason: metadata.reason }
			}
		}
		if (!newVideo || !hasRejection) {
			update.duration = getPublishedDuration({ ...video, videoPart: videoPart as ReviewVideo['videoPart'] }, assets)
		}
		const updated = await writeReviewVideo(video, { $set: update, $unset: { claimedUntil: '' } }, session, { isLocked: { $ne: true } })
		await consumeReviewClaim(video.videoId, session)
		const action = hasRejection ? decisions.some(item => item.result === 'approve') ? 'mixedDecision' : 'reject' : 'approve'
		await logVideoReview(updated, actor, action, session, {
			decisions, claimId: claim?.claimId, highlightSessionId: video.highlightSessionId, requestId: body.requestId,
			highlightDurationMs: video.isHighlighted && video.highlightedAt ? now - video.highlightedAt : undefined,
		})
		await markRetiredReviewAssets(video, updated, session)
		if (decisions.some(decision => !decision.target.startsWith('partTitle:'))) {
			await enqueueVideoSearchSync(video.videoId, version, session)
		}
		return { success: true, videoId: video.videoId, reviewVersion: version }
	})

/** 定期清理过期租约并补记审计。 @returns 本批处理完成 */
export const expireReviewClaims = async (): Promise<void> => {
	const now = Date.now()
	const claims = await reviewRead(VideoReviewClaimSchema, { expiresAt: { $lte: now } }, undefined, { expiresAt: 1 }, { page: 1, pageSize: 100 })
	for (const claim of claims) {
		await withMongoDBTransaction(session => cleanupExpiredClaim({ claimId: claim.claimId }, now, session), { readPreference: 'primary' })
	}
}

