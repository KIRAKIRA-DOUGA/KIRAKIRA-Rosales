import { createHmac, randomBytes } from 'node:crypto'
import { ClientSession, InferSchemaType } from 'mongoose'
import { CompleteVideoAssetResponseDto, SelfVideoPartStatusDto, SelfVideoPublishStatus, UploadVideoRequestDto, VideoAssetUploadPartDto, VideoAssetUploadPartResponseDto, VideoAssetUploadResponseDto, VideoPartDto, VideoTierName, VideoTierState } from '../controller/VideoControllerDto.js'
import { safeEqualString } from '../common/HashTool.js'
import { issueCosCredentials } from '../common/CosStorageTool.js'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import {
	abortR2MultipartUpload,
	completeR2MultipartUpload,
	createR2MultipartUpload,
	getR2ObjectText,
	listR2UploadedParts,
	putR2ObjectText,
	R2ObjectLocation,
	R2UploadSessionExpiredError,
	requireEnvironmentVariable,
	signR2UploadPartUrl,
} from '../common/R2StorageTool.js'
import { getTencentCdnUrlTtlSeconds, signTencentCdnUrl } from '../common/TencentCdnTool.js'
import { CURRENT_VIDEO_TIERS, getVideoBaseTier, LEGACY_BASE_VIDEO_TIER, VIDEO_TIERS } from '../common/VideoTier.js'
import { countDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, insertData2MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB, updateManyWithOperators4MongoDB } from '../dbPool/DbClusterPool.js'
import { BlockListSchema } from '../dbPool/schema/BlockSchema.js'
import { UserAuthSchema } from '../dbPool/schema/UserSchema.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { VIDEO_JOB_CANCELLED, VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'
import { isPartPublic, publicPartFilter, publicVideoFilter } from './ReviewStateService.js'
import { checkUserTokenByUuidService } from './UserService.js'
import { getCoverSourceVersion, getImageAssetId, hasPublishedCover, imageAssetUrl, imageSourceKey, publishCover } from './VideoCoverStorageService.js'

const { schemaInstance, collectionName } = VideoAssetSchema
type Asset = InferSchemaType<typeof schemaInstance>
type Job = InferSchemaType<typeof VideoAssetJobSchema.schemaInstance>
type VideoPart = InferSchemaType<typeof VideoSchema.schemaInstance>['videoPart'][number]
type StoredVideoPart = Pick<VideoPart, 'id' | 'videoPartTitle' | 'assetId' | 'pendingReview'> & Partial<Pick<VideoPart, '_id' | 'link'>>
type PrivatePreviewContext = { videoId: number; partId: string; slot: 'current' | 'pending'; reviewVersion: number; scope: 'admin' | 'owner' }

const ID_PATTERN = /^[a-f0-9]{32}$/
const MANIFEST_TIER_ORDER: readonly VideoTierName[] = [...VIDEO_TIERS].reverse()
const MAX_MANIFEST_SYNC_ROUNDS = 5
const COVER_PROCESSING_LEASE_MS = 5 * 60 * 1000
const MULTIPART_PART_SIZE = 16 * 1024 * 1024
const MULTIPART_MAX_BYTES = 8 * 1024 ** 3
const MULTIPART_SIGN_BATCH_SIZE = 32
const UPLOAD_QUOTA_WINDOW_MS = 24 * 60 * 60 * 1000
const SUBMITTABLE_VIDEO_ASSET_STATES = ['queued', 'processing', 'ready']
const retentionFilter = (now: number) => ({ $or: [{ reclaimAfter: null }, { reclaimAfter: { $gt: now } }] })
const SOURCE_KEY_PREFIX = 'source/'
const DASH_KEY_PREFIX = 'dash/'
const MAX_CACHED_MANIFESTS = 200
const publishedManifests = new Map<string, Promise<string>>()

const touchVideoUpload = async (assetId: string, ownerUUID: string, kind: Asset['kind'], uploadId?: string): Promise<boolean> => {
	const result = await findOneAndUpdateWithOperators4MongoDB<Asset>(
		{ assetId, ownerUUID, kind, reclaimStartedAt: null, ...(uploadId ? { uploadId } : {}) },
		{ $set: { updatedAt: Date.now() } },
		schemaInstance, collectionName,
	)
	return result.success
}

const mediaOrigin = (origin = process.env.VIDEO_MEDIA_ORIGIN || ''): string => {
	const url = new URL(origin)
	if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) {
		throw new Error('视频播放域名必须使用 HTTPS')
	}
	return url.origin
}

const videoBuckets = (): { source: string; dash: string } => {
	const source = requireEnvironmentVariable('VIDEO_R2_SOURCE_BUCKET')
	const dash = requireEnvironmentVariable('VIDEO_R2_DASH_BUCKET')
	if (source === dash) {
		throw new Error('原片和 DASH 必须使用不同的 R2 桶')
	}
	return { source, dash }
}

const newVideoStorageProvider = (): 'cos' | 'r2' => process.env.VIDEO_UPLOAD_STORAGE_PROVIDER === 'cos' ? 'cos' : 'r2'

const sourceObject = (key: string, storageProvider: Asset['storageProvider']): R2ObjectLocation => ({
	bucket: storageProvider === 'cos' ? requireEnvironmentVariable('VIDEO_COS_BUCKET') : videoBuckets().source,
	key, allowedPrefix: SOURCE_KEY_PREFIX, storageProvider,
})

const dashObject = (key: string, storageProvider: Asset['storageProvider']): R2ObjectLocation => ({
	bucket: storageProvider === 'cos' ? requireEnvironmentVariable('VIDEO_COS_BUCKET') : videoBuckets().dash,
	key, allowedPrefix: DASH_KEY_PREFIX, storageProvider,
})

/**
 * 根据原片大小计算分片数与分片大小。
 * @param size 原片字节数
 * @returns 有效上传的分片规划
 */
const planR2MultipartUpload = (size: unknown): { size: number; partSize: number; partCount: number } | undefined => {
	if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MULTIPART_MAX_BYTES) {
		return undefined
	}
	return { size, partSize: MULTIPART_PART_SIZE, partCount: Math.ceil(size / MULTIPART_PART_SIZE) }
}

const manifestSecret = (): Buffer => {
	const value = process.env.VIDEO_MANIFEST_SECRET || ''
	if (Buffer.byteLength(value) < 32) {
		throw new Error('未配置视频清单网关密钥')
	}
	return Buffer.from(value)
}

/**
 * 为清单网关生成 HMAC-SHA256 访问令牌。
 * @param assetId 视频素材 ID
 * @param expires 令牌过期时间戳（Unix 秒）
 * @returns 十六进制 HMAC 令牌
 */
const createManifestGatewayToken = (assetId: string, expires: number, previewContext?: string): string => createHmac('sha256', manifestSecret())
	.update(previewContext ? `preview/${assetId}/${expires}/${previewContext}` : `${assetId}/${expires}`)
	.digest('hex')

/**
 * 校验清单网关访问令牌的有效性与过期时间。
 * @param assetId 视频素材 ID
 * @param expires 令牌过期时间戳（Unix 秒）
 * @param token 请求携带的十六进制 HMAC 令牌
 * @returns 是否通过校验
 */
const verifyManifestGatewayToken = (assetId: string, expires: number, token: string, previewContext?: string): boolean => {
	if (!Number.isSafeInteger(expires) || expires <= Math.floor(Date.now() / 1000) || !/^[a-f0-9]{64}$/.test(token)) {
		return false
	}
	return safeEqualString(token, createManifestGatewayToken(assetId, expires, previewContext))
}

const expandSegmentTemplate = (pattern: string, id: string, number: number, time: number, bandwidth: string): string => pattern
	.replaceAll('$RepresentationID$', id)
	.replaceAll('$Time$', String(time))
	.replaceAll('$Bandwidth$', bandwidth)
	.replace(/\$Number(?:%0(\d{1,2})d)?\$/g, (_match, width: string | undefined) => String(number).padStart(Number(width || 0), '0'))

/**
 * 为主 MPD 中的媒体地址生成带腾讯云 CDN Type D 签名的播放清单。
 * - 旧版 SegmentTemplate（`.m4s` 分片）：展开为逐分片签名的 SegmentList。
 * - 新版单文件 DASH（`BaseURL` + 字节范围 SegmentList）：只签名 `BaseURL`，
 *   `Initialization@range` / `SegmentURL@mediaRange` 原样保留，由播放器发起 HTTP Range 请求。
 * @param manifest R2 中的分档或主 MPD
 * @param issuedAt 签发时间戳（Unix 秒）
 * @param basePath 主 MPD 所在的 CDN 路径前缀
 * @returns 可直接播放的带签名 MPD
 */
const renderSignedManifest = (manifest: string, issuedAt: number, basePath: string, cos: boolean): string => {
	if (!basePath.startsWith('/') || !basePath.endsWith('/') || basePath.includes('..') || basePath.includes('\\')) {
		throw new Error('腾讯云 CDN 清单基路径无效')
	}
	return manifest.replace(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g, (_full, attrs: string, content: string) => {
		const id = attrs.match(/\bid="([^"]+)"/)?.[1] || ''
		const bandwidth = attrs.match(/\bbandwidth="([^"]+)"/)?.[1] || ''
		const signedBase = content.replace(/(<BaseURL>\s*)([^<\s]+)(\s*<\/BaseURL>)/g, (_base, before: string, value: string, after: string) => {
			if (/^https?:\/\//.test(value)) {
				return _base
			}
			return before + signTencentCdnUrl(`${basePath}${value}`, issuedAt, cos).replaceAll('&', '&amp;') + after
		})
		const rendered = signedBase.replace(/<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/g, (_template, templateAttrs: string, templateContent: string) => {
			const initialization = templateAttrs.match(/\binitialization="([^"]+)"/)?.[1]
			const media = templateAttrs.match(/\bmedia="([^"]+)"/)?.[1]
			const startNumber = Number(templateAttrs.match(/\bstartNumber="(\d+)"/)?.[1] || 1)
			const timeline = templateContent.match(/<SegmentTimeline\b[^>]*>[\s\S]*?<\/SegmentTimeline>/)?.[0]
			if (!initialization || !media || !timeline) {
				return _template
			}
			// URL 的 & 在 XML 属性中需要转义，播放器解析后仍使用原始的腾讯云 CDN Type D 签名参数。
			const initUrl = signTencentCdnUrl(`${basePath}${expandSegmentTemplate(initialization, id, startNumber, 0, bandwidth)}`, issuedAt, cos).replaceAll('&', '&amp;')
			const segments: string[] = []
			let number = startNumber
			let time = 0
			for (const entry of timeline.matchAll(/<S\b([^>]*)\/?>(?:<\/S>)?/g)) {
				const s = entry[1]
				const duration = Number(s.match(/\bd="(\d+)"/)?.[1] || 0)
				const repeat = Number(s.match(/\br="(-?\d+)"/)?.[1] || 0)
				const explicit = s.match(/\bt="(\d+)"/)?.[1]
				if (explicit) {
					time = Number(explicit)
				}
				if (!duration || repeat < 0) {
					return _template
				}
				for (let index = 0; index <= repeat; index += 1) {
					const segmentUrl = signTencentCdnUrl(`${basePath}${expandSegmentTemplate(media, id, number, time, bandwidth)}`, issuedAt, cos).replaceAll('&', '&amp;')
					segments.push(`<SegmentURL media="${segmentUrl}"/>`)
					number += 1
					time += duration
				}
			}
			const attrsWithoutTemplate = templateAttrs.replace(/\s+(?:initialization|media)="[^"]*"/g, '')
			return `<SegmentList${attrsWithoutTemplate}><Initialization sourceURL="${initUrl}"/>${timeline}${segments.join('')}</SegmentList>`
		})
		return `<Representation${attrs}>${rendered}</Representation>`
	})
}

/**
 * 将多个单档子清单（manifest-<tier>.mpd）按从高到低画质顺序合成为一份主 MPD 清单。
 * @param tierManifests 各已就绪档位对应的 MPD 文本（必须包含基础档）
 * @returns 合并后的 MPEG-DASH 主清单 XML
 */
const mergeDashManifests = (tierManifests: Partial<Record<VideoTierName, string>>): string => {
	const baseTier = getVideoBaseTier(tierManifests)
	const baseManifest = tierManifests[baseTier]
	if (!baseManifest) {
		throw new Error(`缺少 ${baseTier} 基础档清单，无法合成主清单`)
	}
	const representations: string[] = []
	let maxWidth = 0
	let maxHeight = 0

	for (const tier of MANIFEST_TIER_ORDER) {
		const xml = tierManifests[tier]
		if (!xml) {
			continue
		}
		const videoSetMatch = xml.match(/<AdaptationSet\b[^>]*\bcontentType="video"[^>]*>([\s\S]*?)<\/AdaptationSet>/)
		if (!videoSetMatch) {
			throw new Error(`分档 ${tier} 清单缺少视频 AdaptationSet`)
		}
		const repMatches = videoSetMatch[1].match(/<Representation\b[^>]*>[\s\S]*?<\/Representation>/g)
		if (!repMatches?.length) {
			throw new Error(`分档 ${tier} 清单缺少视频 Representation`)
		}
		for (const rep of repMatches) {
			const openTag = rep.match(/^<Representation\b[^>]*>/)?.[0] || ''
			const width = Number(openTag.match(/\bwidth="(\d+)"/)?.[1] || 0)
			const height = Number(openTag.match(/\bheight="(\d+)"/)?.[1] || 0)
			if (width > maxWidth) {
				maxWidth = width
			}
			if (height > maxHeight) {
				maxHeight = height
			}
			representations.push(rep)
		}
	}

	const baseVideoSetRegex = /<AdaptationSet\b([^>]*\bcontentType="video"[^>]*)>[\s\S]*?<\/AdaptationSet>/
	if (!baseVideoSetRegex.test(baseManifest)) {
		throw new Error('基础档清单结构无效，缺少视频 AdaptationSet')
	}

	return baseManifest.replace(baseVideoSetRegex, (_full, attrs: string) => {
		let nextAttrs = attrs
		if (maxWidth > 0) {
			nextAttrs = /\bmaxWidth="\d+"/.test(nextAttrs)
				? nextAttrs.replace(/\bmaxWidth="\d+"/, `maxWidth="${maxWidth}"`)
				: `${nextAttrs} maxWidth="${maxWidth}"`
		}
		if (maxHeight > 0) {
			nextAttrs = /\bmaxHeight="\d+"/.test(nextAttrs)
				? nextAttrs.replace(/\bmaxHeight="\d+"/, `maxHeight="${maxHeight}"`)
				: `${nextAttrs} maxHeight="${maxHeight}"`
		}
		return `<AdaptationSet${nextAttrs}>\n\t\t\t${representations.join('\n\t\t\t')}\n\t\t</AdaptationSet>`
	})
}

/**
 * 将分档清单中的相对媒体路径改写为相对主 MPD 的路径。
 * 兼容两种 Carbon 产物：旧版 SegmentTemplate（`initialization` / `media` 指向 `.m4s` 分片），
 * 以及新版单文件 DASH（`BaseURL` 指向 `.mp4`，SegmentList 仅含字节范围，范围值原样保留）。
 */
const prefixTierManifest = (xml: string, prefix: string): string => xml
	.replace(/(initialization=")(?!https?:\/\/)([^"?]+)(")/g, (_full, before: string, value: string, after: string) => before + prefix + value + after)
	.replace(/(media=")(?!https?:\/\/)([^"?]+)(")/g, (_full, before: string, value: string, after: string) => before + prefix + value + after)
	.replace(/(<BaseURL>\s*)(?!https?:\/\/)([^<?\s]+)(\s*<\/BaseURL>)/g, (_full, before: string, value: string, after: string) => before + prefix + value + after)

const enqueueVideoJobs = async (asset: Asset, uploadId: string, sourceKey: string, sourceSize: number, sourceEtag: string, session?: ClientSession): Promise<void> => {
	const now = Date.now()
	for (const tier of CURRENT_VIDEO_TIERS) {
		const inserted = await insertData2MongoDB({
			jobId: randomBytes(16).toString('hex'),
			assetId: asset.assetId,
			uploadId,
			tier,
			sourceKey,
			sourceSize,
			sourceEtag,
			storageProvider: asset.storageProvider,
			state: 'queued',
			createdAt: now,
			updatedAt: now,
		}, VideoAssetJobSchema.schemaInstance, VideoAssetJobSchema.collectionName, session ? { session, preserveError: true } : undefined)
		if (!inserted.success) {
			throw new Error(`创建 ${tier} 转码任务失败`)
		}
	}
}

/**
 * 合并本次上传中已就绪的各档产物，并发布最新主清单。
 * @param assetId 素材 ID
 * @param uploadId R2 上传代次
 * @param initialAsset 本次结果提交后的素材记录
 * @param canPublish 是否仍允许发布本轮后台补写的清单
 * @returns 当前清单是否已同步或仍在等待基础档
 */
export const syncProgressiveManifest = async (assetId: string, uploadId: string, initialAsset: Asset, canPublish: () => boolean = () => true): Promise<boolean> => {
	let current: Asset | undefined = initialAsset

	for (let round = 0; round < MAX_MANIFEST_SYNC_ROUNDS; round++) {
		try {
			if (!current || (current.reclaimAfter ?? undefined) !== undefined || (current.reclaimStartedAt ?? undefined) !== undefined
				|| current.uploadId !== uploadId || current.sourceBucket !== sourceObject('', current.storageProvider).bucket) {
				return false
			}
			const storageProvider = current.storageProvider
			const baseTier = getVideoBaseTier(current.tiers)
			if (current.tiers?.[baseTier]?.state !== 'ready') {
				return true
			}
			const targetRevision = current.manifestRevision ?? 0
			const manifestKey = `dash/${assetId}/${uploadId}/manifest-${targetRevision}.mpd`
			const readyTiers = MANIFEST_TIER_ORDER.filter(tier => current?.tiers?.[tier]?.state === 'ready'
				&& (tier !== LEGACY_BASE_VIDEO_TIER || tier === baseTier))
			const tierManifests: Partial<Record<VideoTierName, string>> = {}
			await Promise.all(
				readyTiers.map(async tier => {
					const jobs = await selectDataFromMongoDB<InferSchemaType<typeof VideoAssetJobSchema.schemaInstance>>({ assetId, uploadId, tier, state: 'ready' }, { manifestKey: 1, outputPrefix: 1 }, VideoAssetJobSchema.schemaInstance, VideoAssetJobSchema.collectionName, { readPreference: 'primary' })
					const job = jobs.result?.[0]
					if (!job?.manifestKey || !job.outputPrefix) { throw new Error(`缺少 ${tier} 产物清单`) }
					const prefix = job.outputPrefix.replace(`dash/${assetId}/${uploadId}/`, '')
					tierManifests[tier] = prefixTierManifest(await getR2ObjectText(dashObject(job.manifestKey, storageProvider)), prefix)
				}),
			)
			const mergedXml = mergeDashManifests(tierManifests)
			if (!canPublish()) { return false }
			const publishable = await findOneAndUpdateWithOperators4MongoDB<Asset>(
				{ assetId, kind: 'video', uploadId, reclaimAfter: null, reclaimStartedAt: null },
				{ $set: { updatedAt: Date.now() } }, schemaInstance, collectionName,
			)
			if (!publishable.success) { return false }
			await putR2ObjectText(dashObject(manifestKey, storageProvider), mergedXml, { contentType: 'application/dash+xml', cacheControl: 'public, max-age=60' })

			// 基础档已就绪且主清单写入 R2 后，再将顶层素材状态推进至 ready 并记录已同步版本。
			if (!canPublish()) { return false }
			const published = await findOneAndUpdateWithOperators4MongoDB<Asset>({
				assetId,
				kind: 'video',
				uploadId,
				manifestRevision: targetRevision,
				reclaimAfter: null,
				reclaimStartedAt: null,
			}, {
				$set: {
					state: 'ready',
					updatedAt: Date.now(),
					manifestKey,
					publishedManifestKey: manifestKey,
					...(current.durationMs ? { durationMs: current.durationMs } : {}),
				},
				$max: { manifestSyncedRevision: targetRevision, publishedManifestRevision: targetRevision },
			}, schemaInstance, collectionName)
			if (published.result) {
				return true
			}

			const latestQuery = await selectDataFromMongoDB<Asset>(
				{ assetId, uploadId, reclaimAfter: null, reclaimStartedAt: null },
				{ assetId: 1, sourceBucket: 1, storageProvider: 1, state: 1, uploadId: 1, manifestKey: 1, durationMs: 1, manifestRevision: 1, manifestSyncedRevision: 1, tiers: 1 },
				schemaInstance,
				collectionName,
				{ readPreference: 'primary' },
			)
			const latest = latestQuery.result?.[0]
			if (!latest || (latest.manifestRevision ?? 0) === targetRevision) {
				return false
			}
			current = latest
		} catch (error) {
			logging('WARN', '合成 DASH 主清单失败', error, { assetId, uploadId }, { recordingLogs: false })
			return false
		}
	}
	return false
}

/**
 * 补写已有基础档但尚未同步到最新版本的主清单。
 * @param stillOwnsLease 检查本轮调度租约仍有效
 * @returns 完成本轮补写的 Promise
 */
export const reconcileVideoManifestsService = async (stillOwnsLease: () => boolean): Promise<void> => {
	const recent = { $gte: Date.now() - 24 * 60 * 60 * 1000 }
	const assets = await selectDataByAggregateFromMongoDB<Asset>(schemaInstance, collectionName, [
		{ $match: {
			kind: 'video',
			reclaimAfter: null,
			reclaimStartedAt: null,
			$and: [
				{ $or: [
					{ state: { $in: ['queued', 'processing'] } },
					{ state: 'ready', updatedAt: recent },
					// 已就绪的旧素材只记录了分档更新时间。
					{ state: 'ready', updatedAt: { $exists: false }, $or: VIDEO_TIERS.map(tier => ({ [`tiers.${tier}.updatedAt`]: recent })) },
				] },
				{ $or: [
					{ 'tiers.540p.state': 'ready' },
					{ 'tiers.540p': { $exists: false }, 'tiers.480p.state': 'ready' },
				] },
			],
			$expr: { $lt: [{ $ifNull: ['$manifestSyncedRevision', 0] }, '$manifestRevision'] },
		} },
		{ $sort: { updatedAt: -1 } },
		{ $limit: 20 },
	], { readPreference: 'primary' })
	for (const asset of assets.result ?? []) {
		if (!stillOwnsLease()) { return }
		if (asset.uploadId && !await syncProgressiveManifest(asset.assetId, asset.uploadId, asset, stillOwnsLease)) {
			logging('WARN', '后台补写 DASH 主清单失败', undefined, { assetId: asset.assetId }, { recordingLogs: false })
		}
	}
}

const hasR2UploadQuota = async (ownerUUID: string, limit: number, session?: ClientSession): Promise<boolean> => {
	const count = await countDataFromMongoDB<Asset>(
		{ ownerUUID, kind: 'video', state: 'uploading', createdAt: { $gte: Date.now() - UPLOAD_QUOTA_WINDOW_MS } },
		schemaInstance,
		collectionName,
		{ session, readPreference: 'primary', preserveError: true },
	)
	if (!count.success || count.result === undefined) {
		throw new Error('统计 R2 上传会话失败')
	}
	return count.result < limit
}

const describeUploadError = (error: unknown): { reason: string; providerCode?: string; timedOut: boolean } => {
	const safeCode = (value: unknown): string | undefined => typeof value === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : undefined
	const reason = error instanceof Error ? safeCode(error.name) ?? 'unknown' : 'unknown'
	const providerCode = error && typeof error === 'object' && 'code' in error ? safeCode(error.code) : undefined
	return {
		reason,
		providerCode,
		timedOut: reason === 'TimeoutError' || providerCode === 'ETIMEDOUT' || providerCode === 'ESOCKETTIMEDOUT',
	}
}

const r2UploadCredentialFailure = (assetId: string, stage: 'create_multipart' | 'list_parts', error: unknown): VideoAssetUploadResponseDto => {
	const { reason, providerCode, timedOut } = describeUploadError(error)
	const code = timedOut ? 'upload_storage_timeout' : undefined
	logging('ERROR', '获取 R2 视频上传 URL 失败', undefined, { assetId, stage, reason, providerCode, code })
	return code ? { success: false, code, message: '暂时无法连接视频存储，请重试' } : { success: false, message: '获取视频上传凭证失败' }
}

const issueVideoUpload = async (uuid: string, assetId: string, resume: boolean, size: unknown): Promise<VideoAssetUploadResponseDto> => {
	const plan = planR2MultipartUpload(size)
	if (!plan) {
		return { success: false, message: 'R2 分片上传大小无效，最大支持 8 GiB' }
	}
	if (resume) {
		const expired = { success: false, code: 'upload_session_expired', message: 'R2 分片上传会话已失效，请重新上传' } as const
		const lookup = await selectDataFromMongoDB<Asset>(
			{ assetId, ownerUUID: uuid, kind: 'video', reclaimStartedAt: null },
			{ state: 1, uploadId: 1, sourceKey: 1, sourceBucket: 1, storageProvider: 1, multipartUploadId: 1, multipartSize: 1, sourceEtag: 1, sourceSize: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		const asset = lookup.result?.[0]
		if (!lookup.success) {
			throw new Error('读取 R2 上传会话失败')
		}
		if (!asset?.uploadId || !asset.sourceKey) {
			return expired
		}
		const { uploadId, sourceKey: key, sourceEtag, sourceSize, storageProvider } = asset
		const location = sourceObject(key, storageProvider)
		if (location.bucket !== asset.sourceBucket) { return expired }
		if (plan.size !== asset.multipartSize) {
			return { success: false, message: '续传文件大小与原上传会话不一致' }
		}
		if (sourceEtag && sourceSize) {
			return { success: true, provider: 'r2', storageProvider: storageProvider ?? 'r2', assetId, uploadId, key, uploaded: true, etag: sourceEtag, size: sourceSize }
		}
		if (asset.state !== 'uploading' || !asset.multipartUploadId) {
			return expired
		}
		try {
			const uploadedParts = await listR2UploadedParts(location, asset.multipartUploadId)
			return { success: true, provider: 'r2', storageProvider: storageProvider ?? 'r2', assetId, uploadId, key, partSize: plan.partSize, partCount: plan.partCount, uploadedParts }
		} catch (error) {
			if (error instanceof R2UploadSessionExpiredError) {
				return expired
			}
			return r2UploadCredentialFailure(assetId, 'list_parts', error)
		}
	}

	const limit = Number(process.env.VIDEO_MAX_ACTIVE_UPLOADS_24H?.trim() || '5')
	if (!Number.isSafeInteger(limit) || limit < 1) {
		throw new Error('视频上传会话限额配置无效')
	}
	const quotaExceeded = { success: false, code: 'upload_limit_exceeded', message: '24 小时内未完成的上传过多' } as const
	if (!await hasR2UploadQuota(uuid, limit)) {
		return quotaExceeded
	}

	const uploadId = randomBytes(16).toString('hex')
	const key = `source/${assetId}/${uploadId}/input`
	const storageProvider = newVideoStorageProvider()
	const location = sourceObject(key, storageProvider)
	const sourceBucket = location.bucket
	let multipartUploadId: string
	try {
		multipartUploadId = await createR2MultipartUpload(location)
	} catch (error) {
		return r2UploadCredentialFailure(assetId, 'create_multipart', error)
	}
	const abortUnregisteredUpload = async (): Promise<void> => {
		await abortR2MultipartUpload(location, multipartUploadId).catch(error => {
			logging('ERROR', '取消未登记的 R2 分片上传失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' }, { recordingLogs: false })
		})
	}
	try {
		const registered = await withMongoDBTransaction(async session => {
			// 对账户文档的写入使同一用户的并发请求产生写冲突，并用重试后的新快照重新检查限额。
			const guard = await findOneAndUpdateWithOperators4MongoDB(
				{ UUID: uuid },
				{ $inc: { videoUploadQuotaVersion: 1 } },
				UserAuthSchema.schemaInstance,
				UserAuthSchema.collectionName,
				{ session, preserveError: true },
			)
			if (!guard.success) {
				throw new Error('获取 R2 上传会话限额失败')
			}
			if (!await hasR2UploadQuota(uuid, limit, session)) {
				return false
			}
			const now = Date.now()
			const inserted = await insertData2MongoDB<Asset>({
				assetId, ownerUUID: uuid, kind: 'video', state: 'uploading', sourceBucket, sourceKey: key, storageProvider, uploadId,
				dispatchAttempts: 0, manifestRevision: 0, manifestSyncedRevision: 0, publishedManifestRevision: 0,
				multipartUploadId, multipartSize: plan.size, createdAt: now, updatedAt: now,
			}, schemaInstance, collectionName, { session, preserveError: true })
			if (!inserted.success) {
				throw new Error('登记 R2 素材失败')
			}
			return true
		})
		if (!registered) {
			await abortUnregisteredUpload()
			return quotaExceeded
		}
	} catch (error) {
		await abortUnregisteredUpload()
		throw error
	}
	return { success: true, provider: 'r2', storageProvider, assetId, uploadId, key, partSize: plan.partSize, partCount: plan.partCount }
}

/**
 * 为已登录的投稿人分配 R2 视频或 COS 封面对象，或为同一对象续签上传凭证。
 * @param uuid 当前会话 UUID
 * @param token 当前会话凭证
 * @param kind 视频、封面或供现有客户端探测上传服务的请求类型
 * @param previousId 断点续传时使用的原素材标识
 * @param size 分片上传的原片字节数
 * @param legacyCover 是否沿用旧版客户端使用的稿件封面路径
 * @returns 上传服务提供商和临时凭证或分片信息
 */
export const issueVideoAssetUploadService = async (uuid: string, token: string, kind: unknown, previousId: unknown, size: unknown, legacyCover = false): Promise<VideoAssetUploadResponseDto> => {
	if ((kind !== 'video' && kind !== 'cover' && kind !== 'provider' && kind !== 'avatar' && kind !== 'profile-banner' && kind !== 'feed-group-cover')
		|| (previousId !== undefined && (typeof previousId !== 'string' || !ID_PATTERN.test(previousId)))) {
		return { success: false, message: '素材上传参数无效' }
	}
	if (!(await checkUserTokenByUuidService(uuid, token)).success) { return { success: false, message: '请先登录' } }
	if (kind === 'provider') { return { success: true, provider: 'r2', storageProvider: newVideoStorageProvider() } }
	const assetId = typeof previousId === 'string' ? previousId : randomBytes(16).toString('hex')
	if (kind === 'video') {
		try {
			return await issueVideoUpload(uuid, assetId, typeof previousId === 'string', size)
		} catch (error) {
			const { reason, providerCode } = describeUploadError(error)
			logging('ERROR', '获取 R2 视频上传 URL 失败', undefined, { assetId, stage: previousId ? 'resume_lookup' : 'new_session_setup', reason, providerCode })
			return { success: false, message: '获取视频上传凭证失败' }
		}
	}
	const region = process.env.VIDEO_COS_REGION
	const bucket = process.env.VIDEO_COS_BUCKET
	const imageUsage = kind === 'cover' && legacyCover ? undefined : kind
	const key = imageSourceKey(assetId, imageUsage)
	const usageFilter = kind === 'cover' ? { $in: ['cover', null] } : kind
	try {
		if (!region || !bucket) { throw new Error('未配置封面 COS') }
		let image = imageAssetUrl(assetId, imageUsage)
		if (previousId) {
			const previous = await selectDataFromMongoDB<Asset>(
				{ assetId, ownerUUID: uuid, kind: 'cover', imageUsage: usageFilter, bucket, objectKey: key, reclaimStartedAt: null },
				{ state: 1, sourceVersion: 1, imageUsage: 1 },
				schemaInstance,
				collectionName,
				{ readPreference: 'primary' },
			)
			const asset = previous.result?.[0]
			if (!previous.success || !asset) {
				return { success: false, message: '无法续签该封面' }
			}
			image = imageAssetUrl(assetId, asset.imageUsage)
			if (asset.sourceVersion) {
				return { success: true, provider: 'cos', assetId, uploaded: true, versionId: asset.sourceVersion, image }
			}
			if (asset.state !== 'uploading' || !await touchVideoUpload(assetId, uuid, 'cover')) {
				return { success: false, message: '封面上传会话已结束' }
			}
		}

		const actions = ['HeadObject', 'PutObject', 'InitiateMultipartUpload', 'ListMultipartUploads', 'ListParts', 'UploadPart', 'CompleteMultipartUpload', 'AbortMultipartUpload']
		const authorization = await issueCosCredentials(bucket, region, key, actions, 1800)
		if (!previousId) {
			const now = Date.now()
			const inserted = await insertData2MongoDB({ assetId, ownerUUID: uuid, kind: 'cover', imageUsage, state: 'uploading', bucket, objectKey: key, dispatchAttempts: 0, createdAt: now, updatedAt: now }, schemaInstance, collectionName)
			if (!inserted.success) { throw new Error('登记封面失败') }
		}
		return { success: true, provider: 'cos', assetId, region, bucket, key, image, authorization }
	} catch (error) {
		logging('ERROR', '获取封面上传凭证失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' })
		return { success: false, message: '获取封面上传凭证失败' }
	}
}

/**
 * 为当前用户仍在上传的 R2 视频批量签发指定分片的上传地址。
 * @param assetId 素材 ID
 * @param input 上传代次和分片编号
 * @param uuid 当前用户 UUID
 * @returns 分片预签名地址或失败信息
 */
export const getVideoAssetUploadPartService = async (assetId: string, input: unknown, uuid: string): Promise<VideoAssetUploadPartResponseDto> => {
	if (!ID_PATTERN.test(assetId) || !input || typeof input !== 'object') {
		return { success: false, message: '分片上传参数无效' }
	}
	const { uploadId, partNumbers } = input as { uploadId?: unknown; partNumbers?: unknown }
	if (typeof uploadId !== 'string' || !ID_PATTERN.test(uploadId) || !Array.isArray(partNumbers) || !partNumbers.length || partNumbers.length > MULTIPART_SIGN_BATCH_SIZE) {
		return { success: false, message: '分片上传参数无效' }
	}
	const requestedParts = new Set<number>()
	for (const partNumber of partNumbers as unknown[]) {
		if (typeof partNumber !== 'number' || !Number.isSafeInteger(partNumber) || partNumber < 1 || requestedParts.has(partNumber)) {
			return { success: false, message: '分片上传参数无效' }
		}
		requestedParts.add(partNumber)
	}
	try {
		const result = await selectDataFromMongoDB<Asset>(
			{ assetId, ownerUUID: uuid, kind: 'video', state: 'uploading', uploadId, reclaimStartedAt: null },
			{ sourceKey: 1, sourceBucket: 1, storageProvider: 1, multipartUploadId: 1, multipartSize: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		const asset = result.result?.[0]
		const plan = planR2MultipartUpload(asset?.multipartSize)
		if (!result.success || !asset?.sourceKey || !asset.multipartUploadId || !plan || Math.max(...requestedParts) > plan.partCount
			|| !await touchVideoUpload(assetId, uuid, 'video', uploadId)) {
			return { success: false, message: '找不到可上传的分片' }
		}
		const location = sourceObject(asset.sourceKey, asset.storageProvider)
		if (location.bucket !== asset.sourceBucket) {
			return { success: false, message: '找不到分片所在的存储桶' }
		}
		const { multipartUploadId } = asset
		const signed = await Promise.all([...requestedParts].map(async partNumber => {
			const size = Math.min(plan.partSize, plan.size - (partNumber - 1) * plan.partSize)
			return [partNumber, await signR2UploadPartUrl(location, multipartUploadId, partNumber, size)] as const
		}))
		return { success: true, uploadUrls: Object.fromEntries(signed) }
	} catch (error) {
		logging('ERROR', '签发 R2 分片上传地址失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' })
		return { success: false, message: '签发分片上传地址失败，请重试' }
	}
}

const parseR2UploadParts = (input: unknown, count: number): VideoAssetUploadPartDto[] | undefined => {
	if (!Array.isArray(input) || input.length !== count) {
		return undefined
	}
	const parts = new Map<number, string>()
	for (const item of input as unknown[]) {
		if (!item || typeof item !== 'object') {
			return undefined
		}
		const { partNumber, etag } = item as { partNumber?: unknown; etag?: unknown }
		if (typeof partNumber !== 'number' || !Number.isSafeInteger(partNumber) || partNumber < 1 || partNumber > count || parts.has(partNumber) || typeof etag !== 'string') {
			return undefined
		}
		const normalizedEtag = etag.replace(/^"(.*)"$/, '$1')
		if (!/^[a-f0-9]{32}$/i.test(normalizedEtag)) {
			return undefined
		}
		parts.set(partNumber, normalizedEtag.toLowerCase())
	}
	return [...parts].sort(([first], [second]) => first - second).map(([partNumber, etag]) => ({ partNumber, etag }))
}

const completeCoverUpload = async (asset: Asset, versionId: unknown, ownerUUID: string): Promise<CompleteVideoAssetResponseDto> => {
	const { assetId, bucket, objectKey, sourceVersion, state } = asset
	if (typeof versionId !== 'string' || !versionId || versionId.length > 1024 || versionId === 'null' || !bucket || !objectKey) {
		return { success: false, message: '封面版本无效' }
	}
	if (sourceVersion && sourceVersion !== versionId) {
		return { success: false, message: '封面已绑定其他上传版本' }
	}

	// 固定的公开地址只允许同一原图版本写入，重复确认用处理标识竞争，过期时可用同一版本恢复。
	const identity = { assetId, ownerUUID, kind: 'cover' as const }
	const attempt = randomBytes(16).toString('hex')
	const activeCover = { ...identity, sourceVersion: versionId, state: 'processing', attempt }
	const completed = { success: true, message: '封面已确认', queued: true }
	try {
		// 旧部署可能提前写入 ready，只有 COS 上确有 JPEG 才直接返回成功。
		if (state === 'ready' && sourceVersion === versionId && await hasPublishedCover(bucket, assetId, asset.imageUsage)) {
			return completed
		}
		if (state === 'processing' && asset.startedAt && Date.now() - asset.startedAt < COVER_PROCESSING_LEASE_MS) {
			return { success: false, message: '封面正在处理，请稍后重试确认' }
		}
		await getCoverSourceVersion(bucket, objectKey, versionId)
		const now = Date.now()
		const claim = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{ ...identity, state, sourceVersion: sourceVersion ?? null, attempt: asset.attempt ?? null, reclaimStartedAt: null },
			{ $set: { sourceVersion: versionId, state: 'processing', attempt, startedAt: now, updatedAt: now } },
			schemaInstance,
			collectionName,
		)
		if (!claim.success) {
			return { success: false, message: '封面状态已更新，请重试确认' }
		}

		try {
			await publishCover(bucket, objectKey, assetId, versionId, asset.imageUsage)
		} catch (error) {
			// 只回写当前处理的失败状态，防止已过期的请求覆盖后续重试。
			await findOneAndUpdateWithOperators4MongoDB<Asset>(activeCover, { $set: { state: 'failed', updatedAt: Date.now() } }, schemaInstance, collectionName)
			throw error
		}

		const ready = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			activeCover,
			{ $set: { state: 'ready', updatedAt: Date.now() }, $unset: { startedAt: 1 } },
			schemaInstance,
			collectionName,
		)
		return ready.success ? completed : { success: false, message: '封面状态已更新，请重试确认' }
	} catch (error) {
		logging('ERROR', '确认 COS 封面失败', undefined, { assetId, reason: error instanceof Error ? error.message : 'unknown' }, { recordingLogs: false })
		return { success: false, message: '封面处理失败，请重试确认' }
	}
}

/**
 * 确认 R2 视频后加入转码队列，或生成 COS 封面 JPEG 并记录就绪状态。
 * @param assetId 素材 ID
 * @param input R2 的上传代次、大小和分片清单，或封面的 COS 版本 ID
 * @param uuid 当前用户 UUID
 * @param token 当前用户会话凭证
 * @param userImage 是否确认非稿件用途的图片
 * @returns 视频入队或封面处理结果
 */
export const completeVideoAssetService = async (
	assetId: string,
	input: unknown,
	uuid: string,
	token: string,
	userImage = false,
): Promise<CompleteVideoAssetResponseDto> => {
	if (!ID_PATTERN.test(assetId) || !input || typeof input !== 'object') {
		return { success: false, message: '素材确认参数无效' }
	}
	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		return { success: false, message: '请先登录' }
	}
	const body = input as { versionId?: unknown; uploadId?: unknown; parts?: unknown; size?: unknown }
	const assets = await selectDataFromMongoDB<Asset>(
		{ assetId, ownerUUID: uuid, reclaimStartedAt: null, imageUsage: userImage ? { $in: ['avatar', 'profile-banner', 'feed-group-cover'] } : { $in: ['cover', null] } },
		{ assetId: 1, kind: 1, imageUsage: 1, state: 1, bucket: 1, objectKey: 1, sourceVersion: 1, attempt: 1, startedAt: 1, sourceBucket: 1, storageProvider: 1, sourceKey: 1, uploadId: 1, multipartUploadId: 1, multipartSize: 1 },
		schemaInstance,
		collectionName,
		{ readPreference: 'primary' },
	)
	const asset = assets.result?.[0]
	if (!assets.success || !asset || !asset.kind) {
		return { success: false, message: '找不到可确认的素材' }
	}
	if (asset.kind === 'video') {
		const { uploadId, sourceKey, multipartUploadId } = asset
		const plan = planR2MultipartUpload(asset.multipartSize)
		const parts = plan && parseR2UploadParts(body.parts, plan.partCount)
		if (!uploadId || body.uploadId !== uploadId || !sourceKey || !multipartUploadId || !plan || body.size !== plan.size || !parts) {
			return { success: false, message: 'R2 分片上传确认参数无效，请检查上传会话、文件大小和分片清单' }
		}
		try {
			const location = sourceObject(sourceKey, asset.storageProvider)
			if (asset.sourceBucket !== location.bucket || !await touchVideoUpload(assetId, uuid, 'video', uploadId)) {
				return { success: false, message: '找不到可确认的 R2 分片上传会话' }
			}
			const head = await completeR2MultipartUpload(location, multipartUploadId, parts, plan.size)
			const now = Date.now()
			await withMongoDBTransaction(async session => {
				// R2 已合并但调用方尚未收到响应时，重复确认只返回原有任务。
				const confirmed = await selectDataFromMongoDB<Asset>(
					{ assetId, ownerUUID: uuid, kind: 'video', uploadId, sourceSize: head.size, sourceEtag: head.etag },
					{ assetId: 1 },
					schemaInstance,
					collectionName,
					{ session },
				)
				if (!confirmed.success) {
					throw new Error('读取 R2 确认状态失败')
				}
				if (confirmed.result?.length) {
					return
				}
				const tiers = Object.fromEntries(CURRENT_VIDEO_TIERS.map(tier => [`tiers.${tier}`, { state: 'queued', updatedAt: now }]))
				const updated = await findOneAndUpdateWithOperators4MongoDB<Asset>(
					{ assetId, ownerUUID: uuid, kind: 'video', state: 'uploading', uploadId, multipartUploadId, reclaimStartedAt: null },
					{ $set: { state: 'queued', sourceSize: head.size, sourceEtag: head.etag, attempt: uploadId, manifestPrefix: `dash/${assetId}/${uploadId}/`, dispatchAttempts: 1, updatedAt: now, ...tiers } },
					schemaInstance,
					collectionName,
					{ session, preserveError: true },
				)
				if (!updated.success) {
					throw new Error('R2 素材状态已被其他请求改变')
				}
				await enqueueVideoJobs(asset, uploadId, sourceKey, head.size, head.etag, session)
			})
			return { success: true, message: 'R2 素材已确认并加入转码队列', queued: true, attempt: uploadId }
		} catch (error) {
			logging('ERROR', '确认 R2 视频失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' }, { recordingLogs: false })
			return { success: false, code: 'upload_confirmation_retryable', message: '确认 R2 视频失败，请重试' }
		}
	}
	return await completeCoverUpload(asset, body.versionId, uuid)
}

/**
 * 在投稿或编辑事务中确认封面仍可使用，并与后台回收在同一个素材文档上互斥。
 * @param assetId 即将引用的封面 ID
 * @param uuid 当前创作者 UUID
 * @param session 投稿或编辑事务
 * @returns 封面属于创作者并且未进入回收阶段时为 true
 */
export const protectVideoCoverAssetService = async (assetId: string, uuid: string, session: ClientSession): Promise<boolean> => {
	const result = await findOneAndUpdateWithOperators4MongoDB<Asset>(
		{ assetId, ownerUUID: uuid, kind: 'cover', imageUsage: { $in: ['cover', null] }, state: 'ready', reclaimStartedAt: null },
		{ $set: { updatedAt: Date.now() }, $unset: { reclaimAfter: '' } },
		schemaInstance, collectionName, { session, preserveError: true },
	)
	return result.success
}

/**
 * 检查投稿引用的 R2 素材归属和上传状态，以及 COS 封面是否已生成。
 * @param submission 视频投稿请求
 * @param uuid 当前投稿人 UUID
 * @param session 与投稿记录使用同一个数据库事务
 * @returns 所有素材满足投稿条件时返回 true
 */
export const validateVideoAssetsService = async (submission: UploadVideoRequestDto, uuid: string, session: ClientSession): Promise<boolean> => {
	const ids = submission.videoPart.map(part => part.assetId)
	if (!ids.length || ids.some(id => typeof id !== 'string' || !ID_PATTERN.test(id))) {
		return false
	}
	const assets = await selectDataFromMongoDB<Asset>(
		{ assetId: { $in: ids }, kind: 'video', ownerUUID: uuid, state: { $in: SUBMITTABLE_VIDEO_ASSET_STATES }, reclaimStartedAt: null, ...retentionFilter(Date.now()) },
		{ assetId: 1 },
		schemaInstance,
		collectionName,
		{ session },
	)
	if (!assets.success || assets.result?.length !== new Set(ids).size) {
		return false
	}
	if (submission.image === 'default' && process.env.VIDEO_DEFAULT_COVER) {
		return true
	}
	const coverId = getImageAssetId(submission.image, 'cover') ?? getImageAssetId(submission.image)
	return coverId ? protectVideoCoverAssetService(coverId, uuid, session) : false
}

/**
 * 在投稿或编辑事务中将视频素材原子绑定到稿件，防止同一素材被多个稿件使用
 * @param assetIds 本次需要绑定的 R2 视频素材 ID
 * @param uuid 已验证的投稿人 UUID
 * @param videoId 目标稿件的 KVID
 * @param session 投稿或编辑事务
 * @returns 绑定结果；素材已全部绑定到同一个仍存在的稿件时返回该稿件 KVID
 */
export const bindVideoAssetsService = async (assetIds: readonly string[], uuid: string, videoId: number, session: ClientSession): Promise<{ bound: true } | { bound: false; existingVideoId?: number }> => {
	const ids = [...new Set(assetIds)]
	if (!ids.length) {
		return { bound: false }
	}
	const now = Date.now()
	const options = { session, preserveError: true }

	const assetsResult = await selectDataFromMongoDB<Asset>(
		{ assetId: { $in: ids }, kind: 'video', ownerUUID: uuid, state: { $in: SUBMITTABLE_VIDEO_ASSET_STATES }, reclaimStartedAt: null, ...retentionFilter(now) },
		{ assetId: 1, boundVideoId: 1 },
		schemaInstance,
		collectionName,
		options,
	)
	const assets = assetsResult.result ?? []
	if (!assetsResult.success || assets.length !== ids.length) {
		return { bound: false }
	}

	const boundVideoIds = [...new Set(assets.map(asset => asset.boundVideoId).filter((boundVideoId): boundVideoId is number => typeof boundVideoId === 'number'))]
	const staleIds: number[] = []
	const existingIds: number[] = []
	for (const boundVideoId of boundVideoIds) {
		const videoCount = await countDataFromMongoDB(
			{ videoId: boundVideoId, uploaderUUID: uuid, deletedAt: null },
			VideoSchema.schemaInstance,
			VideoSchema.collectionName,
			options,
		)
		if (videoCount.success && (videoCount.result ?? 0) > 0) {
			existingIds.push(boundVideoId)
		} else {
			staleIds.push(boundVideoId)
		}
	}

	const conflictingIds = existingIds.filter(id => id !== videoId)
	if (conflictingIds.length) {
		const existingVideoId = conflictingIds[0]
		if (assets.every(asset => asset.boundVideoId === existingVideoId)) {
			return { bound: false, existingVideoId }
		}
		return { bound: false }
	}

	// 同一素材的并发投稿会在事务内写入同一个素材文档，后到的事务将因写冲突回滚，不会产生两个绑定成功的稿件。
	for (const assetId of ids) {
		const claimResult = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{
				assetId,
				ownerUUID: uuid,
				kind: 'video',
				state: { $in: SUBMITTABLE_VIDEO_ASSET_STATES },
				reclaimStartedAt: null,
				$and: [retentionFilter(now)],
				$or: [
					{ boundVideoId: { $exists: false } },
					{ boundVideoId: null },
					{ boundVideoId: videoId },
					{ boundVideoId: { $in: staleIds } },
				],
			},
			{ $set: { boundVideoId: videoId }, $unset: { reclaimAfter: '' } },
			schemaInstance,
			collectionName,
			options,
		)
		const asset = claimResult.result
		if (!asset) {
			return { bound: false }
		}
		const { schemaInstance: jobSchema, collectionName: jobCollection } = VideoAssetJobSchema
		const cancelledFilter = { assetId, uploadId: asset.uploadId, state: 'failed', 'error.code': VIDEO_JOB_CANCELLED }
		const cancelled = await selectDataFromMongoDB<Job>(cancelledFilter, { tier: 1 }, jobSchema, jobCollection, options)
		const cancelledTiers = new Set(cancelled.result?.map(job => job.tier))
		if (!cancelledTiers.size) { continue }

		// 重绑与任务恢复必须一起提交，旧租约中的 worker 继续收到 409。
		await updateManyWithOperators4MongoDB(cancelledFilter, {
			$set: { state: 'queued', attempts: 0, updatedAt: now },
			$unset: { leaseId: 1, leaseUntil: 1, retryAt: 1, startedAt: 1, outputPrefix: 1, error: 1, resultDigest: 1 },
		}, jobSchema, jobCollection, options)
		const tierStates = Object.fromEntries([...cancelledTiers].map(tier => [`tiers.${tier}`, { state: 'queued', updatedAt: now }]))
		const baseCancelled = cancelledTiers.has(getVideoBaseTier(asset.tiers))
		await findOneAndUpdateWithOperators4MongoDB<Asset>({ assetId }, {
			$set: { ...tierStates, updatedAt: now, ...(baseCancelled && asset.state !== 'ready' ? { state: 'queued' } : {}) },
		}, schemaInstance, collectionName, options)
	}
	return { bound: true }
}

/**
 * 解析历史直链分 P；兼容仍可使用的 HTTP(S) MP4 素材。
 * @param link 历史分 P 保存的地址
 * @returns 合法的历史视频地址
 */
export const getLegacyVideoPartLink = (link?: string | null): string | undefined => {
	if (!link) { return undefined }
	try {
		const url = new URL(link)
		if ((url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password && /\.mp4$/i.test(url.pathname)) {
			return link
		}
	} catch (error) {
		if (!(error instanceof TypeError)) { throw error }
	}
	return undefined
}

const manifestLink = (assetId: string, previewContext?: string, reclaimAfter = Infinity): { link: string; expiresAt: number } => {
	const expires = Math.min(Math.floor(Date.now() / 1000) + getTencentCdnUrlTtlSeconds(), Math.floor(reclaimAfter / 1000))
	const signature = createManifestGatewayToken(assetId, expires, previewContext)
	const token = previewContext ? `${previewContext}.${signature}` : signature
	const origin = mediaOrigin(process.env.VIDEO_MANIFEST_ORIGIN || '')
	return { link: `${origin}/video/asset/${assetId}/manifest?e=${expires}&token=${token}`, expiresAt: expires * 1000 }
}

const isPrivatePreviewContext = (value: unknown): value is PrivatePreviewContext => {
	return typeof value === 'object' && value !== null
		&& 'videoId' in value && typeof value.videoId === 'number' && Number.isSafeInteger(value.videoId) && value.videoId > 0
		&& 'partId' in value && typeof value.partId === 'string' && /^[a-f0-9]{24}$/i.test(value.partId)
		&& 'reviewVersion' in value && typeof value.reviewVersion === 'number' && Number.isSafeInteger(value.reviewVersion) && value.reviewVersion > 0
		&& 'slot' in value && (value.slot === 'current' || value.slot === 'pending')
		&& 'scope' in value && (value.scope === 'admin' || value.scope === 'owner')
}

const isPrivatePreviewCurrent = async (assetId: string, context: PrivatePreviewContext): Promise<boolean> => {
	const { schemaInstance: videoSchema, collectionName: videoCollection } = VideoSchema
	const videos = await selectDataFromMongoDB(
		{ videoId: context.videoId, deletedAt: null, ...(context.scope === 'owner' ? { isLocked: { $ne: true } } : {}) },
		{ videoPart: 1, reviewVersion: 1 }, videoSchema, videoCollection, { readPreference: 'primary' },
	)
	const video = videos.result?.[0]
	if (!videos.success || !video || (video.reviewVersion ?? 1) !== context.reviewVersion) { return false }
	return video.videoPart.some(part => part._id?.toHexString() === context.partId
		&& (context.slot === 'pending' ? part.pendingAssetId : part.assetId) === assetId)
}

/**
 * 给已完成权限校验的管理或创作者接口签发指定版本和素材槽位的预览地址。
 * @param assetId 服务端从稿件解析的素材 ID
 * @param context 稿件、分 P、槽位、审核版本及预览权限范围
 * @returns 预览地址及服务器过期时间，素材未就绪时为空
 */
export const getPrivateVideoAssetPreviewService = async (assetId: string, context: PrivatePreviewContext): Promise<{ link: string; expiresAt: number } | undefined> => {
	if (!ID_PATTERN.test(assetId) || !isPrivatePreviewContext(context) || !(await isPrivatePreviewCurrent(assetId, context))) { return undefined }
	const assets = await selectDataFromMongoDB<Asset>(
		{ assetId, state: 'ready', kind: 'video', reclaimStartedAt: null }, { publishedManifestKey: 1, reclaimAfter: 1 }, schemaInstance, collectionName, { readPreference: 'primary' },
	)
	const asset = assets.result?.[0]
	if (!assets.success || !asset?.publishedManifestKey?.startsWith(`dash/${assetId}/`)
		|| (asset.reclaimAfter ?? Infinity) <= Date.now() + 1000) { return undefined }
	return manifestLink(assetId, Buffer.from(JSON.stringify(context)).toString('base64url'), asset.reclaimAfter ?? undefined)
}

/**
 * 为已发布 R2 清单的可见分 P 生成播放地址，并标记仍在处理的分辨率档位。
 * @param parts 稿件分 P 列表
 * @param includePlayback 是否为当前用户签发播放地址
 * @returns 保留顺序的播放器数据
 */
export const getVideoPartLinksService = async (parts: StoredVideoPart[], includePlayback = true): Promise<VideoPartDto[]> => {
	const ids = parts.map(part => part.assetId).filter((id): id is string => Boolean(id))
	const readyAssets = new Map<string, { link?: string; pendingTiers?: VideoTierName[]; duration?: number }>()
	if (ids.length) {
		const assets = await selectDataFromMongoDB<Asset>(
			{ assetId: { $in: ids }, state: 'ready', kind: 'video' },
			{ assetId: 1, publishedManifestKey: 1, tiers: 1, durationMs: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		if (!assets.success) {
			throw new Error('读取播放素材失败')
		}
		for (const asset of assets.result ?? []) {
			const link = includePlayback && asset.publishedManifestKey?.startsWith(`dash/${asset.assetId}/`)
				? manifestLink(asset.assetId).link : undefined
			const pendingTiers = link ? VIDEO_TIERS.filter(tier => {
				const state = asset.tiers?.[tier]?.state
				return state === 'queued' || state === 'processing'
			}) : undefined
			readyAssets.set(asset.assetId, { link, pendingTiers, duration: asset.durationMs ?? undefined })
		}
	}
	return parts.map(({ _id, id, videoPartTitle, assetId, link }) => {
		const asset = assetId ? readyAssets.get(assetId) : undefined
		const pendingTiers = asset?.pendingTiers
		return {
			id,
			...(_id ? { partId: _id.toHexString() } : {}),
			...(assetId ? { assetId } : {}),
			videoPartTitle,
			...(asset?.duration !== undefined ? { duration: asset.duration } : {}),
			link: asset?.link ?? (includePlayback && !assetId ? getLegacyVideoPartLink(link) ?? '' : ''),
			...(pendingTiers?.length ? { pendingTiers } : {}),
		}
	})
}

/**
 * 按稿件及分 P 的可见性与屏蔽关系重新签发播放清单地址。
 * @param assetId 视频素材 ID
 * @param videoId 所属稿件 KVID
 * @param uuid 会话用户 UUID
 * @param token 会话令牌
 * @returns HTTP 状态及授权后的播放链接
 */
export const refreshVideoAssetLinkService = async (assetId: string, videoId: number, uuid?: string, token?: string): Promise<{ status: number; link?: string }> => {
	if (!ID_PATTERN.test(assetId) || !Number.isSafeInteger(videoId) || videoId <= 0) {
		return { status: 404 }
	}
	const videos = await selectDataFromMongoDB<InferSchemaType<typeof VideoSchema.schemaInstance>>(
		{ videoId, ...publicVideoFilter }, { videoPart: 1, uploaderUUID: 1 }, VideoSchema.schemaInstance, VideoSchema.collectionName,
		{ readPreference: 'primary' }, undefined, { page: 1, pageSize: 1 },
	)
	const video = videos.result?.[0]
	const publicPart = video?.videoPart.find(part => part.assetId === assetId && isPartPublic(part))
	if (!videos.success || !video || !publicPart) {
		return { status: 404 }
	}
	if (uuid && token && (await checkUserTokenByUuidService(uuid, token)).success) {
		if (uuid !== video.uploaderUUID) {
			// 已拿到双方 UUID，直接在主节点检查双向屏蔽关系。
			const blocks = await selectDataFromMongoDB<InferSchemaType<typeof BlockListSchema.schemaInstance>>(
				{
					type: 'block',
					$or: [
						{ operatorUUID: uuid, value: video.uploaderUUID },
						{ operatorUUID: video.uploaderUUID, value: uuid },
					],
				},
				{ value: 1 }, BlockListSchema.schemaInstance, BlockListSchema.collectionName,
				{ readPreference: 'primary' }, undefined, { page: 1, pageSize: 1 },
			)
			if (!blocks.success || blocks.result?.length) {
				return { status: 403 }
			}
		}
	}
	const [part] = await getVideoPartLinksService([publicPart])
	return part?.link ? { status: 200, link: part.link } : { status: 404 }
}

/**
 * 读取已发布主清单并生成带腾讯云 CDN Type D 分片签名的播放清单。
 * @param assetId 视频素材 ID
 * @param expires 清单网关过期时间
 * @param token 清单网关令牌
 * @returns 可播放 MPD 文本，不存在或鉴权失败时返回 undefined
 */
export const getSignedManifestService = async (assetId: string, expires: number, token: string): Promise<string | undefined> => {
	if (!ID_PATTERN.test(assetId) || token.length > 512) { return undefined }
	const [contextOrToken, signature, extra] = token.split('.')
	if (signature !== undefined) {
		if (extra !== undefined || !/^[a-zA-Z0-9_-]+$/.test(contextOrToken) || !verifyManifestGatewayToken(assetId, expires, signature, contextOrToken)) { return undefined }
		const context: unknown = JSON.parse(Buffer.from(contextOrToken, 'base64url').toString('utf8'))
		if (!isPrivatePreviewContext(context) || !(await isPrivatePreviewCurrent(assetId, context))) { return undefined }
	} else {
		if (!verifyManifestGatewayToken(assetId, expires, contextOrToken)) { return undefined }
		const videos = await selectDataFromMongoDB(
			{ ...publicVideoFilter, videoPart: { $elemMatch: { assetId, ...publicPartFilter } } },
			{ videoId: 1 }, VideoSchema.schemaInstance, VideoSchema.collectionName,
			{ readPreference: 'primary' }, undefined, { page: 1, pageSize: 1 },
		)
		if (!videos.success || !videos.result?.length) { return undefined }
	}
	const assets = await selectDataFromMongoDB<Asset>({ assetId, kind: 'video', state: 'ready', reclaimStartedAt: null }, { publishedManifestKey: 1, storageProvider: 1 }, schemaInstance, collectionName, { readPreference: 'primary' })
	const asset = assets.result?.[0]
	const key = asset?.publishedManifestKey
	if (!key?.startsWith(`dash/${assetId}/`)) { return undefined }
	const basePath = `/${key.slice(0, key.lastIndexOf('/') + 1)}`
	// 腾讯云 CDN Type D 使用十进制签发时刻 t，由 CDN 节点按控制台配置的 TTL 计算过期时间；
	// 用 expires - ttl 反推签发时刻并限制不超过当前时间，避免重复请求同一清单延长分片授权。
	const now = Math.floor(Date.now() / 1000)
	const issuedAt = Math.min(now, expires - getTencentCdnUrlTtlSeconds())
	if (issuedAt <= 0) { return undefined }
	const cacheKey = `${asset?.storageProvider ?? 'r2'}:${key}`
	const manifest = publishedManifests.get(cacheKey) ?? getR2ObjectText(dashObject(key, asset?.storageProvider))
	publishedManifests.delete(cacheKey)
	publishedManifests.set(cacheKey, manifest)
	if (publishedManifests.size > MAX_CACHED_MANIFESTS) {
		const oldestKey = publishedManifests.keys().next().value
		if (oldestKey) { publishedManifests.delete(oldestKey) }
	}
	let xml: string
	try {
		xml = await manifest
	} catch (error) {
		if (publishedManifests.get(cacheKey) === manifest) { publishedManifests.delete(cacheKey) }
		throw error
	}
	return renderSignedManifest(xml, issuedAt, basePath, asset?.storageProvider === 'cos')
}

/**
 * 批量聚合创作者本人名下稿件的转码、高清分档与审核状态。
 * @param videos 创作者上传的原始稿件记录列表
 * @param ownerUuid 已校验的创作者私有 UUID
 * @returns 按原顺序对齐的稿件状态摘要列表
 */
export const summarizeCreatorVideoStatusService = async (
	videos: { videoPart: StoredVideoPart[]; coverAssetId?: string | null; pendingReview: boolean }[],
	ownerUuid: string,
): Promise<{
	publishStatus: SelfVideoPublishStatus
	hdPending: boolean
	readyPartCount: number
	totalPartCount: number
	readyTiers: VideoTierName[]
	partStatuses: SelfVideoPartStatusDto[]
	pendingPartCount: number
}[]> => {
	const assetIds = new Set<string>()
	for (const video of videos) {
		for (const part of video.videoPart) {
			if (part.assetId) {
				assetIds.add(part.assetId)
			}
		}
		if (video.coverAssetId) {
			assetIds.add(video.coverAssetId)
		}
	}

	const assetMap = new Map<string, Pick<Asset, 'assetId' | 'kind' | 'state' | 'tiers'>>()
	if (assetIds.size > 0) {
		const assetsResult = await selectDataFromMongoDB<Asset>(
			{ assetId: { $in: [...assetIds] }, ownerUUID: ownerUuid },
			{ _id: 0, assetId: 1, kind: 1, state: 1, tiers: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		if (assetsResult.success && assetsResult.result) {
			for (const asset of assetsResult.result) {
				assetMap.set(asset.assetId, asset)
			}
		}
	}

	return videos.map(video => {
		let hasFailed = false
		let hasInProgress = false
		let hdPending = false
		let readyPartCount = 0
		const r2PartReadyTiersList: VideoTierName[][] = []

		const partStatuses: SelfVideoPartStatusDto[] = video.videoPart.map(part => {
			if (!part.assetId) {
				readyPartCount++
				return {
					id: part.id,
					videoPartTitle: part.videoPartTitle,
					state: 'ready',
					readyTiers: [],
					...(part.pendingReview === true ? { pendingReview: true } : {}),
				}
			}
			const asset = assetMap.get(part.assetId)
			const partState = (asset?.state ?? 'uploading') as SelfVideoPartStatusDto['state']
			if (partState === 'ready') {
				readyPartCount++
			} else if (partState === 'failed') {
				hasFailed = true
			} else {
				hasInProgress = true
			}

			const tiersObj: Partial<Record<VideoTierName, VideoTierState>> = {}
			const readyTiers: VideoTierName[] = []
			if (asset?.tiers) {
				const baseTier = getVideoBaseTier(asset.tiers)
				for (const tier of VIDEO_TIERS) {
					const tierState = asset.tiers[tier]?.state as VideoTierState | undefined
					if (tierState) {
						tiersObj[tier] = tierState
						if (tierState === 'ready') {
							readyTiers.push(tier)
						}
						if (partState === 'ready' && tier !== baseTier && (tierState === 'queued' || tierState === 'processing')) {
							hdPending = true
						}
					}
				}
			}
			if (readyTiers.length > 0) {
				r2PartReadyTiersList.push(readyTiers)
			}

			return {
				id: part.id,
				videoPartTitle: part.videoPartTitle,
				state: partState,
				readyTiers,
				...(Object.keys(tiersObj).length > 0 ? { tiers: tiersObj } : {}),
				...(part.pendingReview === true ? { pendingReview: true } : {}),
			}
		})

		if (video.coverAssetId) {
			const coverAsset = assetMap.get(video.coverAssetId)
			if (coverAsset?.state === 'failed') {
				hasFailed = true
			} else if (!coverAsset || coverAsset.state !== 'ready') {
				hasInProgress = true
			}
		}

		let publishStatus: SelfVideoPublishStatus = 'published'
		if (video.pendingReview) {
			if (hasFailed) {
				publishStatus = 'transcode_failed'
			} else if (hasInProgress) {
				publishStatus = 'transcoding'
			} else {
				publishStatus = 'pending_review'
			}
		}

		const readyTiers = r2PartReadyTiersList.length > 0
			? VIDEO_TIERS.filter(tier => r2PartReadyTiersList.every(list => list.includes(tier)))
			: []

		return {
			publishStatus,
			hdPending,
			readyPartCount,
			totalPartCount: video.videoPart.length,
			readyTiers,
			partStatuses,
			pendingPartCount: video.pendingReview ? 0 : partStatuses.filter(part => part.pendingReview === true).length,
		}
	})
}
