import { FilterQuery, InferSchemaType } from 'mongoose'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import { reclaimR2VideoUpload } from '../common/R2StorageTool.js'
import { countDataFromMongoDB, deleteManyDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'
import { FeedGroupSchema } from '../dbPool/schema/FeedSchema.js'
import { UserInfoSchema } from '../dbPool/schema/UserSchema.js'
import { r2VideoAssetStorageFilter, r2VideoStorageFilter, VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { ReviewVideo, VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'
import { imageAssetUrls, reclaimCoverAsset } from './VideoCoverStorageService.js'

const { schemaInstance, collectionName } = VideoAssetSchema
type Asset = InferSchemaType<typeof schemaInstance>

const ORPHAN_AGE_MS = 7 * 86_400_000
// 等待最近签发的上传和转码临时凭证失效，并为完成上传及主清单写入留出余量。
const QUIET_AGE_MS = 65 * 60_000
const RECOVERY_LEASE_MS = 10 * 60_000
const SWEEP_INTERVAL_MS = 60_000
const SWEEP_BATCH_SIZE = 50

const reclaimable = (now: number): FilterQuery<Asset> => ({
	reclaimedAt: null,
	$or: [{ kind: { $ne: 'video' } }, r2VideoAssetStorageFilter],
	$and: [
		{
			$or: [
				{ reclaimAfter: { $lte: now } },
				{ reclaimAfter: null, boundVideoId: null, createdAt: { $lte: now - ORPHAN_AGE_MS } },
			],
		},
		{ $or: [{ reclaimLeaseUntil: null }, { reclaimLeaseUntil: { $lte: now } }] },
		{ $or: [{ updatedAt: { $lte: now - QUIET_AGE_MS } }, { updatedAt: null }] },
		{ $or: [
			{ state: { $in: ['uploading', 'ready', 'failed'] } },
			{ kind: 'cover', state: 'processing' },
			{ kind: 'video', reclaimAfter: { $lte: now }, state: { $in: ['queued', 'processing'] } },
		] },
	],
})

const protectedReferences = (asset: Asset): FilterQuery<ReviewVideo> => {
	const { assetId } = asset
	if (asset.kind === 'video') {
		return {
			deletedAt: null,
			$or: [
				{ 'videoPart.assetId': assetId },
				{ videoPart: { $elemMatch: { pendingAssetId: assetId, pendingAssetStatus: { $ne: 'rejected' } } } },
			],
		}
	}
	const origin = process.env.VIDEO_MEDIA_ORIGIN
	const images = origin ? imageAssetUrls(assetId, asset.imageUsage) : []
	return {
		deletedAt: null,
		$or: [
			{ coverAssetId: assetId },
			{ 'pendingRevision.coverAssetId': assetId, 'pendingRevision.status': { $ne: 'rejected' } },
			...(images.length ? [{ image: { $in: images } }, { 'pendingRevision.image': { $in: images }, 'pendingRevision.status': { $ne: 'rejected' } }] : []),
		],
	}
}

const reserveForReclamation = async (assetId: string): Promise<Asset | undefined> =>
	withMongoDBTransaction(async session => {
		const now = Date.now()
		const query = { ...reclaimable(now), assetId }
		const options = { session, preserveError: true } as const
		const candidates = await selectDataFromMongoDB<Asset>(query, undefined, schemaInstance, collectionName, options)
		const asset = candidates.result?.[0]
		if (!asset) {
			return undefined
		}
		const usage = asset.imageUsage
		if (asset.kind === 'cover' && process.env.VIDEO_DEFAULT_COVER?.endsWith(`/${assetId}.jpg`)) {
			return undefined
		}
		let references
		if (usage === 'avatar' || usage === 'profile-banner') {
			const field = usage === 'avatar' ? 'avatar' : 'userBannerImage'
			references = await countDataFromMongoDB(
				{ UUID: asset.ownerUUID, [field]: { $in: imageAssetUrls(assetId, usage) } }, UserInfoSchema.schemaInstance, UserInfoSchema.collectionName, options,
			)
		} else if (usage === 'feed-group-cover') {
			references = await countDataFromMongoDB(
				{ feedGroupCreatorUuid: asset.ownerUUID, customCover: { $in: imageAssetUrls(assetId, usage) } }, FeedGroupSchema.schemaInstance, FeedGroupSchema.collectionName, options,
			)
		} else {
			references = await countDataFromMongoDB(protectedReferences(asset), VideoSchema.schemaInstance, VideoSchema.collectionName, options)
		}
		if (!references.success) {
			throw new Error('读取图片引用失败')
		}
		if (references.result) {
			return undefined
		}
		if (asset.kind === 'video') {
			const jobs = await countDataFromMongoDB(
				{ assetId, state: 'processing', leaseUntil: { $gt: now }, ...r2VideoStorageFilter },
				VideoAssetJobSchema.schemaInstance, VideoAssetJobSchema.collectionName, options,
			)
			if (jobs.result) {
				return undefined
			}
		}

		// 先持久化回收状态。新绑定、重新签发上传凭证和后台转码都与此素材文档的写入互斥。
		const reserved = await findOneAndUpdateWithOperators4MongoDB<Asset>(query, {
			$set: { reclaimStartedAt: asset.reclaimStartedAt ?? now, reclaimLeaseUntil: now + RECOVERY_LEASE_MS },
		}, schemaInstance, collectionName, options)
		return reserved.result
	})

const reclaimAsset = async (asset: Asset): Promise<void> => {
	const { assetId, reclaimStartedAt, reclaimLeaseUntil } = asset
	if (asset.kind === 'video' && asset.uploadId && asset.sourceBucket && asset.sourceKey) {
		await reclaimR2VideoUpload(assetId, asset.uploadId, asset.sourceBucket, asset.sourceKey, asset.multipartUploadId)
	} else if (asset.kind === 'cover' && asset.bucket && asset.objectKey) {
		await reclaimCoverAsset(asset.bucket, asset.objectKey, assetId, asset.imageUsage)
	} else {
		throw new Error('待回收素材缺少可验证的对象定位信息')
	}
	await withMongoDBTransaction(async session => {
		const options = { session, preserveError: true }
		const finalized = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{ assetId, reclaimStartedAt, reclaimLeaseUntil, reclaimedAt: null, ...(asset.kind === 'video' ? r2VideoAssetStorageFilter : {}) },
			{ $set: { state: 'failed', reclaimedAt: Date.now() }, $unset: {
				reclaimLeaseUntil: '', multipartUploadId: '', sourceVersion: '', manifestKey: '', publishedManifestKey: '', tiers: '',
			} },
			schemaInstance, collectionName, options,
		)
		if (finalized.result && asset.kind === 'video') {
			await deleteManyDataFromMongoDB({ assetId, ...r2VideoStorageFilter }, VideoAssetJobSchema.schemaInstance, VideoAssetJobSchema.collectionName, options)
		}
	})
}

/**
 * 启动已退役素材及孤儿上传的定时回收，并在回收失败时等待租约超时后重试。
 * @returns 停止继续调度回收批次的回调
 */
export const startVideoAssetReclamationService = (): (() => void) => {
	let stopped = false
	let cursor = ''
	let timer: ReturnType<typeof setTimeout> | undefined
	const sweep = async (): Promise<void> => {
		try {
			const assets = await selectDataFromMongoDB<Asset>(
				{ ...reclaimable(Date.now()), assetId: { $gt: cursor } }, { assetId: 1 },
				schemaInstance, collectionName, { readPreference: 'primary', preserveError: true },
				{ assetId: 1 }, { page: 1, pageSize: SWEEP_BATCH_SIZE },
			)
			const candidates = assets.result ?? []
			cursor = candidates.length === SWEEP_BATCH_SIZE ? candidates.at(-1)?.assetId ?? '' : ''
			for (const { assetId } of candidates) {
				if (stopped) {
					break
				}
				try {
					const asset = await reserveForReclamation(assetId)
					if (asset) {
						await reclaimAsset(asset)
					}
				} catch (error) {
					logging('WARN', '视频素材回收未完成', undefined, {
						assetId, reason: error instanceof Error ? error.name : 'unknown',
					}, { recordingLogs: false })
				}
			}
		} catch (error) {
			logging('WARN', '待回收视频素材查询失败', undefined, {
				reason: error instanceof Error ? error.name : 'unknown',
			}, { recordingLogs: false })
		} finally {
			if (!stopped) {
				timer = setTimeout(() => void sweep(), SWEEP_INTERVAL_MS)
				timer.unref()
			}
		}
	}
	timer = setTimeout(() => void sweep(), SWEEP_INTERVAL_MS)
	timer.unref()
	return () => {
		stopped = true
		clearTimeout(timer)
	}
}
