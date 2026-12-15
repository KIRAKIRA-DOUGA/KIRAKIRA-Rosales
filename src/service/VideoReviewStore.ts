import { createHash, randomUUID } from 'node:crypto'
import { ClientSession, FilterQuery, InferSchemaType, Schema, UpdateQuery } from 'mongoose'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import { getVideoBaseTier } from '../common/VideoTier.js'
import { deleteOneDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, insertData2MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { OrderByType } from '../dbPool/DbClusterPoolTypes.js'
import { isRetiredCosVideoAsset, VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { ReviewVideo, ReviewVideoPart, ReviewVideoRevision, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { VideoReviewClaim, VideoReviewClaimSchema, VideoReviewLog, VideoReviewLogSchema, VideoReviewRequestSchema } from '../dbPool/schema/VideoReviewSchema.js'
import { getReviewStatus } from './ReviewStateService.js'
import { getLegacyVideoPartLink } from './VideoAssetService.js'

export type ReviewActor = { uuid: string; uid?: number }
export type ReviewRequestIdentity = { requestId: string; requestBody?: Record<string, unknown> }
export type ReviewContext = ReviewRequestIdentity & { videoId: number; reviewVersion: number; claimId?: string; highlightSessionId?: string }
export type ReviewSuccess = { success: true; videoId: number; reviewVersion: number }
export type Asset = InferSchemaType<typeof VideoAssetSchema.schemaInstance>
export type ProcessingState = 'ready' | 'waiting' | 'failed'
type Collection<T> = { schemaInstance: Schema<T>; collectionName: string }

export class VideoReviewError extends Error {
	constructor(readonly code: string, message: string, readonly status = 409) {
		super(message)
	}
}

export const reviewTasksFilter: FilterQuery<ReviewVideo> = {
	deletedAt: null,
	$or: [
		{ reviewStatus: 'pending' },
		{ reviewStatus: null, pendingReview: true },
		{ reviewStatus: 'approved', pendingReview: true },
		{
			$and: [
				{ pendingReview: { $ne: true }, $or: [{ reviewStatus: 'approved' }, { reviewStatus: null }] },
				{ $or: [
					{ 'videoPart.reviewStatus': 'pending' },
					{ videoPart: { $elemMatch: { reviewStatus: null, pendingReview: true } } },
					{ videoPart: { $elemMatch: { reviewStatus: 'approved', pendingReview: true } } },
					{ 'videoPart.pendingAssetStatus': 'pending' },
					{ videoPart: { $elemMatch: { pendingTitle: { $type: 'string' } } } },
					{ 'pendingRevision.status': 'pending' },
				] },
			],
		},
	],
}

/** 从主节点读取审核相关记录。 @param collection 集合 @param query 过滤条件 @param session 事务 @param sort 排序 @param pagination 分页 @returns 当前记录 */
export const reviewRead = async <T>(collection: Collection<T>, query: FilterQuery<T>, session?: ClientSession, sort?: OrderByType<T>, pagination?: { page: number; pageSize: number }): Promise<T[]> => {
	const result = await selectDataFromMongoDB<T>(query, {}, collection.schemaInstance, collection.collectionName, { session, readPreference: 'primary', preserveError: true }, sort, pagination)
	return result.result ?? []
}

/** 向审核集合写入记录并保留事务的原始错误。 @param collection 集合 @param data 记录 @param session 事务 @returns 写入完成 */
export const reviewInsert = async <T>(collection: Collection<T>, data: T, session: ClientSession): Promise<void> => {
	const result = await insertData2MongoDB<T>(data, collection.schemaInstance, collection.collectionName, { session, preserveError: true })
	if (!result.success) {
		throw new Error(result.message)
	}
}

/** 按 KVID 读取现行稿件。 @param videoId 稿件 KVID @param session 事务 @returns 当前稿件 */
export const readReviewVideo = async (videoId: number, session?: ClientSession): Promise<ReviewVideo> => {
	const [video] = await reviewRead(VideoSchema, { videoId }, session)
	if (!video || (video.deletedAt ?? undefined) !== undefined) {
		throw new VideoReviewError('VIDEO_DELETED', '稿件不存在或已删除', 404)
	}
	return video
}

/** 判断审核上下文是否仍是当前版本。 @param video 事务中读取的稿件 @param context 客户端上下文 @returns 校验通过 */
export const checkReviewVersion = (video: ReviewVideo, context: Pick<ReviewContext, 'reviewVersion'>): void => {
	if ((video.reviewVersion ?? 1) !== context.reviewVersion) {
		throw new VideoReviewError('VERSION_CONFLICT', '稿件版本已变化，请重新加载')
	}
}

/** 判断操作者是否可修改当前稿件。 @param video 稿件 @param actor 操作者 @param owner 是否为创作者操作 @returns 校验通过 */
export const checkReviewActor = (video: ReviewVideo, actor: ReviewActor, owner: boolean): void => {
	if (owner ? video.uploaderUUID !== actor.uuid : video.uploaderUUID === actor.uuid) {
		throw new VideoReviewError(owner ? 'FORBIDDEN' : 'OWN_VIDEO', owner ? '无权访问稿件' : '不能审核本人稿件', 403)
	}
}

/** 检查稿件锁定状态。 @param video 稿件 @returns 校验通过 */
export const checkReviewUnlocked = (video: ReviewVideo): void => {
	if (video.isLocked) {
		throw new VideoReviewError('VIDEO_LOCKED', '稿件已锁定')
	}
}

/** 按读取时的版本原子改写稿件。 @param video 原版本 @param change 更新内容 @param session 事务 @param conditions 附加条件 @returns 更新后的稿件 */
export const writeReviewVideo = async (video: ReviewVideo, change: UpdateQuery<ReviewVideo>, session: ClientSession, conditions: FilterQuery<ReviewVideo> = {}): Promise<ReviewVideo> => {
	const result = await findOneAndUpdateWithOperators4MongoDB<ReviewVideo>(
		{ ...conditions, videoId: video.videoId, deletedAt: null, reviewVersion: video.reviewVersion ?? null },
		change, VideoSchema.schemaInstance, VideoSchema.collectionName, { session, preserveError: true },
	)
	if (!result.result) {
		throw new VideoReviewError('VERSION_CONFLICT', '稿件版本已变化，请重新加载')
	}
	return result.result
}

/** 获取事务内或当前有效的租约。 @param query 租约过滤条件 @param now 服务端时间 @param session 事务 @returns 有效租约 */
export const findReviewClaim = async (query: FilterQuery<VideoReviewClaim>, now: number, session?: ClientSession): Promise<VideoReviewClaim | undefined> => {
	const [claim] = await reviewRead(VideoReviewClaimSchema, { ...query, expiresAt: { $gt: now } }, session)
	return claim
}

/** 按稿件删除租约，租约缓存在同一稿件更新中清除。 @param videoId 稿件 KVID @param session 事务 @returns 删除完成 */
export const consumeReviewClaim = async (videoId: number, session: ClientSession): Promise<void> => {
	await deleteOneDataFromMongoDB({ videoId }, VideoReviewClaimSchema.schemaInstance, VideoReviewClaimSchema.collectionName, { session, preserveError: true })
}

export const closedHighlight = {
	isHighlighted: false,
	highlightSessionId: null,
	highlightNote: null,
	highlightedAt: null,
	highlightedByUUID: null,
	highlightedByUid: null,
	highlightCommentCount: 0,
}

/** 创作者修改后保持高亮并开始新讨论轮次。 @param video 修改前的稿件 @param hasTargets 是否仍有审核任务 @param now 服务端时间 @returns 高亮更新字段 */
export const reviseHighlight = (video: ReviewVideo, hasTargets: boolean, now: number): Partial<ReviewVideo> => {
	if (!video.isHighlighted) { return {} }
	return hasTargets
		? { highlightSessionId: randomUUID(), highlightedAt: now, highlightCommentCount: 0 }
		: closedHighlight
}

/** 事务内提交审核审计记录。 @param video 稿件 @param actor 操作者 @param action 操作 @param session 事务 @param fields 附加审计字段 @returns 写入完成 */
export const logVideoReview = async (video: ReviewVideo, actor: ReviewActor, action: string, session: ClientSession, fields: Omit<Partial<VideoReviewLog>, 'decisions'> & { decisions?: readonly object[] } = {}): Promise<void> => {
	await reviewInsert(VideoReviewLogSchema, {
		videoId: video.videoId,
		reviewVersion: video.reviewVersion ?? 1,
		operatorUUID: actor.uuid,
		operatorUid: actor.uid,
		action,
		createdAt: Date.now(),
		...fields,
		decisions: fields.decisions as VideoReviewLog['decisions'],
	}, session)
}

const canonicalize = (value: unknown): unknown => {
	if (Array.isArray(value)) { return value.map(canonicalize) }
	if (value && typeof value === 'object') {
		return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right)).map(([key, item]) => [key, canonicalize(item)]))
	}
	return value
}

/** 以操作者、动作和请求标识去重，响应与各副作用同时提交。 @param actor 操作者 @param action 动作 @param body 请求体 @param operation 事务操作 @returns 首次成功响应 */
export const runReviewMutation = async <T extends object>(actor: ReviewActor, action: string, body: ReviewRequestIdentity, operation: (session: ClientSession) => Promise<T>): Promise<T> => {
	if (!/^[a-zA-Z0-9_-]{8,100}$/.test(body.requestId)) {
		throw new VideoReviewError('INVALID_REQUEST', '缺少有效的 requestId', 400)
	}
	const scope = { operatorUUID: actor.uuid, action, requestId: body.requestId }
	const bodyHash = createHash('sha256').update(JSON.stringify(canonicalize(body.requestBody ?? body))).digest('hex')

	// 并发的首次请求由唯一索引收敛，输家在新事务中读取已提交响应。
	for (let attempt = 0; attempt < 3; attempt++) {
		try {
			return await withMongoDBTransaction(async session => {
				const [prior] = await reviewRead(VideoReviewRequestSchema, scope, session)
				if (prior && prior.expiresAt.getTime() > Date.now()) {
					if (prior.bodyHash !== bodyHash) {
						throw new VideoReviewError('IDEMPOTENCY_CONFLICT', '请求标识已被其他操作内容使用')
					}
					return prior.response as T
				}
				const response = await operation(session)
				const result = { bodyHash, response, expiresAt: new Date(Date.now() + 86_400_000) }
				if (prior) {
					await findOneAndUpdateWithOperators4MongoDB(scope, { $set: result }, VideoReviewRequestSchema.schemaInstance, VideoReviewRequestSchema.collectionName, { session, preserveError: true })
				} else {
					await reviewInsert(VideoReviewRequestSchema, { ...scope, ...result }, session)
				}
				return response
			}, { readPreference: 'primary' })
		} catch (error) {
			if (!error || typeof error !== 'object' || !('code' in error) || error.code !== 11000 || attempt === 2) {
				throw error
			}
		}
	}
	throw new Error('审核事务重试用尽')
}

/** 获取分 P 稳定标识。 @param part 分 P @returns 标识 */
export const reviewPartId = (part: ReviewVideoPart): string => String(part._id ?? '')

/** 为修订比较提取可审字段。 @param data 元数据 @returns 统一表示的业务值 */
export const normalizedReviewMetadata = (data: Omit<ReviewVideoRevision, 'status' | 'submittedAt' | 'reason'>) => ({
	title: data.title,
	image: data.image,
	coverAssetId: data.coverAssetId || '',
	description: data.description || '',
	videoCategory: data.videoCategory,
	copyright: data.copyright,
	originalAuthor: data.originalAuthor || '',
	originalLink: data.originalLink || '',
	pushToFeed: data.pushToFeed,
	ensureOriginal: data.ensureOriginal,
	videoTagList: data.videoTagList.map(tag => ({
		tagId: tag.tagId,
		tagNameList: tag.tagNameList.map(group => ({
			lang: group.lang,
			tagName: group.tagName.map(name => ({
				name: name.name, isDefault: name.isDefault, isOriginalTagName: Boolean(name.isOriginalTagName),
			})),
		})),
	})),
})

/** 从最新稿件重新计算审核范围。 @param video 稿件 @returns 当前审核目标 */
export const getReviewTargets = (video: ReviewVideo): { targetPartIds: string[]; metadata: boolean; partSourceIds: string[]; partTitleIds: string[] } => {
	const status = getReviewStatus(video)
	if (status === 'pending') {
		return { targetPartIds: video.videoPart.map(reviewPartId), metadata: false, partSourceIds: [], partTitleIds: [] }
	}
	if (status === 'approved') {
		return {
			targetPartIds: video.videoPart.filter(part => getReviewStatus(part) === 'pending').map(reviewPartId),
			metadata: video.pendingRevision?.status === 'pending',
			partSourceIds: video.videoPart.filter(part => part.pendingAssetStatus === 'pending').map(reviewPartId),
			partTitleIds: video.videoPart.filter(part => part.pendingTitle).map(reviewPartId),
		}
	}
	return { targetPartIds: [], metadata: false, partSourceIds: [], partTitleIds: [] }
}

/** 判断稿件是否有实际审核目标。 @param video 稿件 @returns 是否存在待处理目标 */
export const hasReviewTargets = (video: ReviewVideo): boolean => {
	const targets = getReviewTargets(video)
	return targets.metadata || targets.targetPartIds.length > 0 || targets.partSourceIds.length > 0 || targets.partTitleIds.length > 0
}

/** 批量取得稿件所引用的现有与修订素材。 @param videos 稿件列表 @param session 事务 @returns 素材索引 */
export const readReviewAssets = async (videos: ReviewVideo[], session?: ClientSession): Promise<Map<string, Asset>> => {
	const ids = new Set<string>()
	for (const video of videos) {
		for (const assetId of [video.coverAssetId, video.pendingRevision?.coverAssetId, ...video.videoPart.flatMap(part => [part.assetId, part.pendingAssetId])]) {
			if (assetId) { ids.add(assetId) }
		}
	}
	if (!ids.size) { return new Map() }
	const assets = await reviewRead(VideoAssetSchema, { assetId: { $in: [...ids] } }, session)
	return new Map(assets.map(asset => [asset.assetId, asset]))
}

/** 返回目标素材的基础档就绪状态。 @param asset 素材 @param kind 类型 @param ownerUUID 创作者 @param legacyLink 历史链接 @returns 处理状态 */
export const getReviewAssetState = (asset: Asset | undefined, kind: 'video' | 'cover', ownerUUID: string, legacyLink?: string | null): ProcessingState => {
	if (!asset) {
		if (kind === 'cover') { return legacyLink ? 'ready' : 'failed' }
		return getLegacyVideoPartLink(legacyLink) ? 'ready' : 'failed'
	}
	if (asset.kind !== kind || asset.ownerUUID !== ownerUUID || asset.state === 'failed') { return 'failed' }
	if (kind === 'cover') { return asset.state === 'ready' ? 'ready' : 'waiting' }
	if (isRetiredCosVideoAsset(asset)) { return 'failed' }
	const tier = asset.tiers?.[getVideoBaseTier(asset.tiers)]
	if (tier?.state === 'failed') { return 'failed' }
	return asset.state === 'ready' && Boolean(asset.publishedManifestKey || asset.manifestKey) && (!tier || tier.state === 'ready') ? 'ready' : 'waiting'
}

/** 校验本次审查的素材，关联失败状态优先。 @param video 稿件 @param assets 关联素材 @returns 审核素材就绪状态 */
export const getReviewReadiness = (video: ReviewVideo, assets: Map<string, Asset>): ProcessingState => {
	const targets = getReviewTargets(video)
	if ([...targets.targetPartIds, ...targets.partSourceIds, ...targets.partTitleIds].some(id => !id)) { return 'waiting' }
	const newVideo = getReviewStatus(video) === 'pending'
	const revision = targets.metadata ? video.pendingRevision : undefined
	const coverChanged = revision && (revision.image !== video.image || (revision.coverAssetId ?? '') !== (video.coverAssetId ?? ''))
	const cover = newVideo ? video : coverChanged ? revision : undefined
	const states: ProcessingState[] = []
	if (cover) {
		states.push(getReviewAssetState(assets.get(cover.coverAssetId ?? ''), 'cover', video.uploaderUUID, cover.coverAssetId ? undefined : cover.image))
	}
	for (const part of video.videoPart) {
		const id = reviewPartId(part)
		if (targets.targetPartIds.includes(id)) {
			states.push(getReviewAssetState(assets.get(part.assetId ?? ''), 'video', video.uploaderUUID, part.assetId ? undefined : part.link))
		}
		if (targets.partSourceIds.includes(id)) {
			states.push(getReviewAssetState(assets.get(part.pendingAssetId ?? ''), 'video', video.uploaderUUID))
		}
	}
	return states.includes('failed') ? 'failed' : states.includes('waiting') ? 'waiting' : 'ready'
}

