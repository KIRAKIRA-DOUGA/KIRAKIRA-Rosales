import { isDeepStrictEqual } from 'node:util'
import { Types } from 'mongoose'
import { EditVideoPartDto, EditVideoRequestDto } from '../controller/VideoControllerDto.js'
import { ReviewVideo, ReviewVideoPart, ReviewVideoRevision } from '../dbPool/schema/VideoSchema.js'
import { bindVideoAssetsService, protectVideoCoverAssetService } from './VideoAssetService.js'
import { getReviewStatus, isPartPublic, reviewStateFields } from './ReviewStateService.js'
import { enqueueVideoSearchSync } from './VideoSearchSyncService.js'
import { getImageAssetId } from './VideoCoverStorageService.js'
import { getPublishedDuration, markRetiredReviewAssets } from './VideoReviewService.js'
import { ReviewActor, ReviewContext, ReviewSuccess, VideoReviewError, checkReviewActor, checkReviewUnlocked, checkReviewVersion, consumeReviewClaim, hasReviewTargets, logVideoReview, normalizedReviewMetadata, readReviewAssets, readReviewVideo, reviewPartId, reviseHighlight, runReviewMutation, writeReviewVideo } from './VideoReviewStore.js'

type Metadata = Omit<ReviewVideoRevision, 'status' | 'submittedAt' | 'reason'>

const metadataFrom = (request: EditVideoRequestDto, video: ReviewVideo, now: number): Metadata => {
	const image = request.image === 'default' ? process.env.VIDEO_DEFAULT_COVER : request.image
	const previous = video.pendingRevision?.image === image ? video.pendingRevision : video
	let coverAssetId = previous.coverAssetId
	if (image !== previous.image) {
		coverAssetId = null
		if (image !== process.env.VIDEO_DEFAULT_COVER) {
			const coverId = getImageAssetId(image, 'cover') ?? getImageAssetId(image)
			if (!coverId) {
				throw new VideoReviewError('INVALID_ASSET', '封面地址不合法', 400)
			}
			coverAssetId = coverId
		}
	}
	if (!image) { throw new VideoReviewError('INVALID_ASSET', '缺少可用封面', 400) }
	return {
		title: request.title, image, coverAssetId: coverAssetId ?? null, description: request.description ?? null,
		videoCategory: request.videoCategory, copyright: request.copyright, originalAuthor: request.originalAuthor ?? null,
		originalLink: request.originalLink ?? null, pushToFeed: request.pushToFeed, ensureOriginal: request.ensureOriginal,
		videoTagList: request.videoTagList.map(tag => ({ ...tag, editDateTime: now })) as ReviewVideo['videoTagList'],
	}
}

const clearPartReason = {
	rejectReasonCodes: null, rejectReasonSnapshot: null, rejectReasonDetail: null, rejectedAt: null, rejectedByUUID: null,
}

const editReviewParts = (items: EditVideoPartDto[] | undefined, video: ReviewVideo, now: number, published: boolean) => {
	if (!items) { return { videoPart: video.videoPart, added: [] as string[] } }
	const previous = [...video.videoPart]
	const included = new Set<number>()
	const added: string[] = []
	const parts = items.map((item, index) => {
		const itemAsset = item.assetId
		const partIndex = previous.findIndex((part, oldIndex) => !included.has(oldIndex) && (
			item.partId ? reviewPartId(part) === item.partId : itemAsset ? part.assetId === itemAsset : Boolean(item.link) && !part.assetId && part.link === item.link
		))
		const part = previous[partIndex]
		const videoPartTitle = item.videoPartTitle.trim()
		if (!part) {
			if (!itemAsset || item.partId) { throw new VideoReviewError('INVALID_PART', '分 P 标识无效或缺少新素材', 400) }
			added.push(itemAsset)
			return { _id: new Types.ObjectId(), id: index, videoPartTitle, assetId: itemAsset, editDateTime: now, ...reviewStateFields('pending') }
		}
		if (item.link !== undefined && (part.assetId || item.link !== part.link)) {
			throw new VideoReviewError('INVALID_PART', '历史链接只能用于保留现有素材', 400)
		}
		included.add(partIndex)
		const publishedPart = published && isPartPublic(part)
		const renamed = publishedPart
			? part.videoPartTitle.trim() !== videoPartTitle && part.pendingTitle !== videoPartTitle
			: part.videoPartTitle !== videoPartTitle
		if (publishedPart && renamed && process.env.VIDEO_PART_TITLE_REVIEW_ENABLED !== 'true') {
			throw new VideoReviewError('PART_TITLE_REVIEW_UNAVAILABLE', '已发布分 P 暂停接受标题修改')
		}
		const replacement = itemAsset && itemAsset !== part.assetId && (itemAsset !== part.pendingAssetId || part.pendingAssetStatus === 'rejected')
			? itemAsset : undefined
		const updated = {
			...part,
			_id: part._id ?? new Types.ObjectId(),
			id: index,
			videoPartTitle: publishedPart ? part.videoPartTitle : videoPartTitle,
			// 旧创作中心重排时回传线上标题；撤回待审标题使用放弃修订接口。
			pendingTitle: publishedPart ? (renamed ? videoPartTitle : part.pendingTitle) : null,
			editDateTime: renamed || index !== part.id || replacement ? now : part.editDateTime,
		}
		if (replacement) {
			added.push(replacement)
			if (publishedPart) {
				return { ...updated, pendingAssetId: replacement, pendingAssetStatus: 'pending' as const, pendingAssetReason: null }
			}
			return { ...updated, assetId: replacement, link: null, ...reviewStateFields('pending'), ...clearPartReason }
		}
		if (renamed && published && getReviewStatus(part) === 'rejected') {
			return { ...updated, ...reviewStateFields('pending'), ...clearPartReason }
		}
		return updated
	})
	const allReferences = parts.flatMap(part => {
		const storedPart = part as ReviewVideoPart
		return [storedPart.assetId, storedPart.pendingAssetId].filter(Boolean)
	})
	if (added.some(assetId => allReferences.filter(id => id === assetId).length > 1)) {
		throw new VideoReviewError('INVALID_ASSET', '分 P 素材重复', 400)
	}
	return { videoPart: parts as ReviewVideo['videoPart'], added }
}

/** 以锁定和版本为条件保存创作者编辑，已发布内容写入修订。 @param actor 创作者 @param body 编辑请求 @returns 保存结果 */
export const editCreatorReviewVideo = async (actor: ReviewActor, body: EditVideoRequestDto & ReviewContext): Promise<ReviewSuccess> =>
	runReviewMutation(actor, 'edit', body, async session => {
		const video = await readReviewVideo(body.videoId, session)
		checkReviewActor(video, actor, true)
		checkReviewUnlocked(video)
		checkReviewVersion(video, body)
		const now = Date.now()
		const state = getReviewStatus(video)
		const published = state === 'approved'
		const previousMetadata = video.pendingRevision ?? video
		const metadata = metadataFrom(body, video, now)
		const previousValues = normalizedReviewMetadata(previousMetadata)
		const proposedValues = normalizedReviewMetadata(metadata)
		const changedMetadata = !isDeepStrictEqual(previousValues, proposedValues)
		if (isDeepStrictEqual(previousValues.videoTagList, proposedValues.videoTagList)) {
			metadata.videoTagList = previousMetadata.videoTagList
		}
		if (changedMetadata && metadata.coverAssetId && (metadata.coverAssetId !== previousMetadata.coverAssetId || video.pendingRevision?.status === 'rejected')) {
			if (!await protectVideoCoverAssetService(metadata.coverAssetId, actor.uuid, session)) {
				throw new VideoReviewError('INVALID_ASSET', '封面尚未就绪、已回收或无权使用', 400)
			}
		}
		const { videoPart: editedParts, added } = editReviewParts(body.videoPart, video, now, published)
		let videoPart = editedParts
		if (!videoPart.length || (published && !videoPart.some(isPartPublic))) {
			throw new VideoReviewError('MINIMUM_PART_COUNT', '稿件至少需要保留一个有效分 P；已发布稿件须保留一个已通过的分 P', 400)
		}
		if (added.length) {
			const bound = await bindVideoAssetsService(added, actor.uuid, video.videoId, session)
			if (bound.bound === false && bound.existingVideoId !== video.videoId) {
				throw new VideoReviewError('INVALID_ASSET', '视频素材无效或已由其他稿件使用', 400)
			}
		}
		const changedParts = videoPart.length !== video.videoPart.length || videoPart.some((part, index) => {
			const old = video.videoPart[index]
			return reviewPartId(part) !== reviewPartId(old) || part.videoPartTitle !== old.videoPartTitle
				|| (part.pendingTitle ?? null) !== (old.pendingTitle ?? null) || part.assetId !== old.assetId || part.pendingAssetId !== old.pendingAssetId
				|| part.pendingAssetStatus !== old.pendingAssetStatus || getReviewStatus(part) !== getReviewStatus(old)
		})
		if (!changedMetadata && !changedParts) { return { success: true, videoId: video.videoId, reviewVersion: body.reviewVersion } }
		if (!published) {
			videoPart = videoPart.map(part => ({ ...part, ...reviewStateFields('pending'), ...clearPartReason })) as ReviewVideo['videoPart']
		}
		const version = body.reviewVersion + 1
		const change: Record<string, unknown> = { reviewVersion: version, videoPart, editDateTime: now }
		if (published && changedMetadata) {
			change.pendingRevision = { ...metadata, status: 'pending', submittedAt: now }
		} else if (!published) {
			Object.assign(change, ...(changedMetadata ? [metadata] : []), reviewStateFields('pending'), clearPartReason)
		}
		if (state === 'rejected' || (published && hasReviewTargets({ ...video, ...change, videoPart }))) { change.reviewSkippedBy = [] }
		const after = { ...video, ...change, videoPart }
		const hasTargets = hasReviewTargets(after)
		Object.assign(change, reviseHighlight(video, hasTargets, now))
		const acceptedPartRemoved = video.videoPart.some(part => isPartPublic(part) && !videoPart.some(next => reviewPartId(next) === reviewPartId(part)))
		if (published && acceptedPartRemoved) {
			change.duration = getPublishedDuration(after, await readReviewAssets([after], session))
		}
		const updated = await writeReviewVideo(video, {
			$set: change, ...(!hasTargets ? { $unset: { claimedUntil: '' } } : {}),
		}, session, { uploaderUUID: actor.uuid, isLocked: { $ne: true } })
		if (!hasTargets) { await consumeReviewClaim(video.videoId, session) }
		await markRetiredReviewAssets(video, updated, session)
		if (state === 'rejected' || (published && hasTargets)) {
			await logVideoReview(updated, actor, 'resubmit', session, { requestId: body.requestId, highlightSessionId: updated.highlightSessionId })
		}
		if (published && acceptedPartRemoved) {
			await logVideoReview(updated, actor, 'removeApprovedPart', session, { requestId: body.requestId })
			await enqueueVideoSearchSync(video.videoId, version, session)
		}
		return { success: true, videoId: video.videoId, reviewVersion: version }
	})

/** 放弃元数据或指定分 P 的换源及标题修订。 @param actor 创作者 @param body 含可选分 P 的修订请求 @returns 新版本 */
export const discardCreatorRevision = async (actor: ReviewActor, body: ReviewContext & { partId?: string }): Promise<ReviewSuccess> =>
	runReviewMutation(actor, 'discardRevision', body, async session => {
		const video = await readReviewVideo(body.videoId, session)
		checkReviewActor(video, actor, true)
		checkReviewUnlocked(video)
		checkReviewVersion(video, body)
		const target = body.partId ? video.videoPart.find(part => reviewPartId(part) === body.partId) : undefined
		if (body.partId ? !target?.pendingTitle && !target?.pendingAssetStatus : !video.pendingRevision) {
			throw new VideoReviewError('NO_REJECTED_REVISION', '没有可放弃的修订')
		}
		const version = body.reviewVersion + 1
		const now = Date.now()
		const change = body.partId
			? { videoPart: video.videoPart.map(part => part === target ? {
				...part,
				pendingTitle: null,
				pendingAssetId: null,
				pendingAssetStatus: null,
				pendingAssetReason: null,
			} : part) as ReviewVideo['videoPart'] }
			: { pendingRevision: null }
		const hasTargets = hasReviewTargets({ ...video, ...change })
		const updated = await writeReviewVideo(video, {
			$set: { ...change, ...reviseHighlight(video, hasTargets, now), reviewVersion: version, editDateTime: now },
			...(!hasTargets ? { $unset: { claimedUntil: '' } } : {}),
		}, session, { uploaderUUID: actor.uuid, isLocked: { $ne: true } })
		if (!hasTargets) { await consumeReviewClaim(video.videoId, session) }
		await markRetiredReviewAssets(video, updated, session)
		await logVideoReview(updated, actor, 'discardRevision', session, { requestId: body.requestId })
		return { success: true, videoId: video.videoId, reviewVersion: version }
	})

