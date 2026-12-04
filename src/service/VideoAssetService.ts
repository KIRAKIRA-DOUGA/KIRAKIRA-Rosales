import { randomBytes } from 'node:crypto'
import { ClientSession, InferSchemaType } from 'mongoose'
import { sts } from 'tencentcloud-sdk-nodejs-sts'
import { CompleteVideoAssetResponseDto, SelfVideoPartStatusDto, SelfVideoPublishStatus, UploadVideoRequestDto, VideoAssetUploadPartDto, VideoAssetUploadPartResponseDto, VideoAssetUploadResponseDto, VideoPartDto, VideoTierName, VideoTierState } from '../controller/VideoControllerDto.js'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import { CURRENT_VIDEO_TIERS, getVideoBaseTier, LEGACY_BASE_VIDEO_TIER, VIDEO_TIERS } from '../common/VideoTier.js'
import { countDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, insertData2MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { abortR2MultipartUpload, completeR2MultipartUpload, planR2MultipartUpload, readR2Text, r2SourceBucket, signR2UploadPart, startR2MultipartUpload, writeR2Text } from './R2StorageService.js'
import { createManifestGatewayToken, getTencentCdnUrlTtlSeconds, renderSignedManifest, verifyManifestGatewayToken } from './TencentCdnPlaybackService.js'
import { logging } from './loggingService.js'
import { checkUserTokenByUuidService } from './UserService.js'
import { getCoverSourceVersion, hasPublishedCover, publishCover } from './VideoCoverStorageService.js'

const { schemaInstance, collectionName } = VideoAssetSchema
type Asset = InferSchemaType<typeof schemaInstance>
type StoredVideoPart = Pick<
	InferSchemaType<typeof VideoSchema.schemaInstance>['videoPart'][number],
	'id' | 'videoPartTitle' | 'assetId' | 'pendingReview'
>

const ID_PATTERN = /^[a-f0-9]{32}$/
const MANIFEST_TIER_ORDER: readonly VideoTierName[] = [...VIDEO_TIERS].reverse()
const MAX_MANIFEST_SYNC_ROUNDS = 5
const COVER_PROCESSING_LEASE_MS = 5 * 60 * 1000

const mediaOrigin = (origin = process.env.VIDEO_MEDIA_ORIGIN || ''): string => {
	const url = new URL(origin)
	if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) {
		throw new Error('视频播放域名必须使用 HTTPS')
	}
	return url.origin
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

const prefixTierManifest = (xml: string, prefix: string): string => xml
	.replace(/(initialization=")(?!https?:\/\/)([^"?]+)(")/g, (_full, before: string, value: string, after: string) => before + prefix + value + after)
	.replace(/(media=")(?!https?:\/\/)([^"?]+)(")/g, (_full, before: string, value: string, after: string) => before + prefix + value + after)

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
 * @returns 当前清单是否已同步或仍在等待基础档
 */
export const syncProgressiveManifest = async (assetId: string, uploadId: string, initialAsset: Asset): Promise<boolean> => {
	let current: Asset | undefined = initialAsset

	for (let round = 0; round < MAX_MANIFEST_SYNC_ROUNDS; round++) {
		try {
			if (!current || current.uploadId !== uploadId || current.sourceBucket !== r2SourceBucket()) {
				return false
			}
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
					tierManifests[tier] = prefixTierManifest(await readR2Text(job.manifestKey), prefix)
				}),
			)
			const mergedXml = mergeDashManifests(tierManifests)
			await writeR2Text(manifestKey, mergedXml)

			// 基础档已就绪且主清单写入 R2 后，再将顶层素材状态推进至 ready 并记录已同步版本。
			await findOneAndUpdateWithOperators4MongoDB<Asset>({
				assetId,
				kind: 'video',
				uploadId,
				manifestRevision: targetRevision,
			}, {
				$set: {
					state: 'ready',
					manifestKey,
					publishedManifestKey: manifestKey,
					...(current.durationMs ? { durationMs: current.durationMs } : {}),
				},
				$max: { manifestSyncedRevision: targetRevision, publishedManifestRevision: targetRevision },
			}, schemaInstance, collectionName)

			const latestQuery = await selectDataFromMongoDB<Asset>(
				{ assetId, uploadId },
				{ assetId: 1, sourceBucket: 1, state: 1, uploadId: 1, manifestKey: 1, durationMs: 1, manifestRevision: 1, manifestSyncedRevision: 1, tiers: 1 },
				schemaInstance,
				collectionName,
				{ readPreference: 'primary' },
			)
			const latest = latestQuery.result?.[0]
			if (!latest || (latest.manifestRevision ?? 0) === targetRevision) {
				return true
			}
			current = latest
		} catch (error) {
			logging('ERROR', '合成 DASH 主清单失败', error, { assetId, uploadId }, { recordingLogs: false })
			return false
		}
	}
	return true
}

const issueR2VideoUpload = async (uuid: string, assetId: string, resume: boolean, size: unknown): Promise<VideoAssetUploadResponseDto> => {
	const plan = planR2MultipartUpload(size)
	if (!plan) {
		return { success: false, message: 'R2 分片上传大小无效，最大支持 8 GiB' }
	}
	const sourceBucket = r2SourceBucket()
	if (resume) {
		const lookup = await selectDataFromMongoDB<Asset>(
			{ assetId, ownerUUID: uuid, kind: 'video', sourceBucket },
			{ state: 1, uploadId: 1, sourceKey: 1, multipartUploadId: 1, multipartSize: 1, sourceEtag: 1, sourceSize: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		const asset = lookup.result?.[0]
		if (!lookup.success || !asset?.uploadId || !asset.sourceKey || !asset.multipartUploadId) {
			return { success: false, message: '找不到可续传的 R2 素材' }
		}
		const { uploadId, sourceKey: key, sourceEtag, sourceSize } = asset
		if (plan.size !== asset.multipartSize) {
			return { success: false, message: '续传文件大小与原上传会话不一致' }
		}
		if (sourceEtag && sourceSize) {
			return { success: true, provider: 'r2', assetId, uploadId, key, uploaded: true, etag: sourceEtag, size: sourceSize }
		}
		if (asset.state !== 'uploading') {
			return { success: false, message: '素材当前无法继续上传' }
		}
		return { success: true, provider: 'r2', assetId, uploadId, key, partSize: plan.partSize, partCount: plan.partCount }
	}

	const uploadId = randomBytes(16).toString('hex')
	const key = `source/${assetId}/${uploadId}/input`
	const multipartUploadId = await startR2MultipartUpload(key)
	try {
		const inserted = await insertData2MongoDB<Asset>({
			assetId, ownerUUID: uuid, kind: 'video', state: 'uploading', sourceBucket, sourceKey: key, uploadId,
			dispatchAttempts: 0, manifestRevision: 0, manifestSyncedRevision: 0, publishedManifestRevision: 0,
			multipartUploadId, multipartSize: plan.size,
		}, schemaInstance, collectionName)
		if (!inserted.success) {
			throw new Error('登记 R2 素材失败')
		}
	} catch (error) {
		await abortR2MultipartUpload(key, multipartUploadId).catch(abortError => {
			logging('ERROR', '取消未登记的 R2 分片上传失败', undefined, { assetId, reason: abortError instanceof Error ? abortError.name : 'unknown' }, { recordingLogs: false })
		})
		throw error
	}
	return { success: true, provider: 'r2', assetId, uploadId, key, partSize: plan.partSize, partCount: plan.partCount }
}

/**
 * 为已登录的投稿人分配 R2 视频或 COS 封面对象，或为同一对象续签上传凭证。
 * @param uuid 当前会话 UUID
 * @param token 当前会话凭证
 * @param kind 视频、封面或供现有客户端探测上传服务的请求类型
 * @param previousId 断点续传时使用的原素材标识
 * @param size 分片上传的原片字节数
 * @returns 上传服务提供商和临时凭证或分片信息
 */
export const issueVideoAssetUploadService = async (uuid: string, token: string, kind: unknown, previousId: unknown, size: unknown): Promise<VideoAssetUploadResponseDto> => {
	if ((kind !== 'video' && kind !== 'cover' && kind !== 'provider') || (previousId !== undefined && (typeof previousId !== 'string' || !ID_PATTERN.test(previousId)))) { return { success: false, message: '素材上传参数无效' } }
	if (!(await checkUserTokenByUuidService(uuid, token)).success) { return { success: false, message: '请先登录' } }
	if (kind === 'provider') { return { success: true, provider: 'r2' } }
	const assetId = typeof previousId === 'string' ? previousId : randomBytes(16).toString('hex')
	if (kind === 'video') {
		try {
			return await issueR2VideoUpload(uuid, assetId, typeof previousId === 'string', size)
		} catch (error) {
			logging('ERROR', '获取 R2 视频上传 URL 失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' })
			return { success: false, message: '获取视频上传凭证失败' }
		}
	}
	const region = process.env.VIDEO_COS_REGION
	const bucket = process.env.VIDEO_COS_BUCKET
	const appId = bucket?.match(/-(\d+)$/)?.[1]
	const secretId = process.env.VIDEO_STS_SECRET_ID
	const secretKey = process.env.VIDEO_STS_SECRET_KEY
	const key = `source/cover/${assetId}`
	try {
		if (!region || !bucket || !appId || !secretId || !secretKey) { throw new Error('未配置封面 COS') }
		const image = `${mediaOrigin()}/covers/${assetId}.jpg`
		if (previousId) {
			const previous = await selectDataFromMongoDB<Asset>(
				{ assetId, ownerUUID: uuid, kind: 'cover', bucket, objectKey: key },
				{ state: 1, sourceVersion: 1 },
				schemaInstance,
				collectionName,
				{ readPreference: 'primary' },
			)
			const asset = previous.result?.[0]
			if (!previous.success || !asset) {
				return { success: false, message: '无法续签该封面' }
			}
			if (asset.sourceVersion) {
				return { success: true, provider: 'cos', assetId, uploaded: true, versionId: asset.sourceVersion, image }
			}
			if (asset.state !== 'uploading') {
				return { success: false, message: '封面上传会话已结束' }
			}
		}

		const client = new sts.v20180813.Client({ credential: { secretId, secretKey }, region })
		const resource = `qcs::cos:${region}:uid/${appId}:${bucket}/${key}`
		const action = ['HeadObject', 'PutObject', 'PostObject', 'InitiateMultipartUpload', 'ListMultipartUploads', 'ListParts', 'UploadPart', 'CompleteMultipartUpload', 'AbortMultipartUpload'].map(name => `name/cos:${name}`)
		const policy = { version: '2.0', statement: [{ effect: 'allow', action, resource: [resource] }] }
		const startTime = Math.floor(Date.now() / 1000)
		const { Credentials, ExpiredTime } = await client.GetFederationToken({ Name: 'RosalesCoverUpload', Policy: encodeURIComponent(JSON.stringify(policy)), DurationSeconds: 1800 })
		if (!Credentials?.TmpSecretId || !Credentials.TmpSecretKey || !Credentials.Token || !ExpiredTime) { throw new Error('COS 未返回完整凭证') }
		if (!previousId) {
			const inserted = await insertData2MongoDB({ assetId, ownerUUID: uuid, kind, state: 'uploading', bucket, objectKey: key, dispatchAttempts: 0 }, schemaInstance, collectionName)
			if (!inserted.success) { throw new Error('登记封面失败') }
		}
		return { success: true, provider: 'cos', assetId, region, bucket, key, image, authorization: { TmpSecretId: Credentials.TmpSecretId, TmpSecretKey: Credentials.TmpSecretKey, SecurityToken: Credentials.Token, StartTime: startTime, ExpiredTime } }
	} catch (error) {
		logging('ERROR', '获取封面上传凭证失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' })
		return { success: false, message: '获取封面上传凭证失败' }
	}
}

/**
 * 为当前用户仍在上传的 R2 视频签发指定分片的上传地址。
 * @param assetId 素材 ID
 * @param input 上传代次和分片编号
 * @param uuid 当前用户 UUID
 * @returns 分片预签名地址或失败信息
 */
export const getVideoAssetUploadPartService = async (assetId: string, input: unknown, uuid: string): Promise<VideoAssetUploadPartResponseDto> => {
	if (!ID_PATTERN.test(assetId) || !input || typeof input !== 'object') {
		return { success: false, message: '分片上传参数无效' }
	}
	const { uploadId, partNumber } = input as { uploadId?: unknown; partNumber?: unknown }
	if (typeof uploadId !== 'string' || !ID_PATTERN.test(uploadId) || typeof partNumber !== 'number' || !Number.isSafeInteger(partNumber) || partNumber < 1) {
		return { success: false, message: '分片上传参数无效' }
	}
	try {
		const result = await selectDataFromMongoDB<Asset>(
			{ assetId, ownerUUID: uuid, kind: 'video', state: 'uploading', uploadId, sourceBucket: r2SourceBucket() },
			{ sourceKey: 1, multipartUploadId: 1, multipartSize: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		const asset = result.result?.[0]
		const plan = planR2MultipartUpload(asset?.multipartSize)
		if (!result.success || !asset?.sourceKey || !asset.multipartUploadId || !plan || partNumber > plan.partCount) {
			return { success: false, message: '找不到可上传的分片' }
		}
		const size = Math.min(plan.partSize, plan.size - (partNumber - 1) * plan.partSize)
		return { success: true, uploadUrl: await signR2UploadPart(asset.sourceKey, asset.multipartUploadId, partNumber, size) }
	} catch (error) {
		logging('ERROR', '签发 R2 分片上传地址失败', undefined, { assetId, partNumber, reason: error instanceof Error ? error.name : 'unknown' })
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
		if (state === 'ready' && sourceVersion === versionId && await hasPublishedCover(bucket, assetId)) {
			return completed
		}
		if (state === 'processing' && asset.startedAt && Date.now() - asset.startedAt < COVER_PROCESSING_LEASE_MS) {
			return { success: false, message: '封面正在处理，请稍后重试确认' }
		}
		await getCoverSourceVersion(bucket, objectKey, versionId)
		const claim = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{ ...identity, state, sourceVersion: sourceVersion ?? null, attempt: asset.attempt ?? null },
			{ $set: { sourceVersion: versionId, state: 'processing', attempt, startedAt: Date.now() } },
			schemaInstance,
			collectionName,
		)
		if (!claim.success) {
			return { success: false, message: '封面状态已更新，请重试确认' }
		}

		try {
			await publishCover(bucket, objectKey, assetId, versionId)
		} catch (error) {
			// 只回写当前处理的失败状态，防止已过期的请求覆盖后续重试。
			await findOneAndUpdateWithOperators4MongoDB<Asset>(activeCover, { $set: { state: 'failed' } }, schemaInstance, collectionName)
			throw error
		}

		const ready = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			activeCover,
			{ $set: { state: 'ready' }, $unset: { startedAt: 1 } },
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
 * @returns 视频入队或封面处理结果
 */
export const completeVideoAssetService = async (
	assetId: string,
	input: unknown,
	uuid: string,
	token: string,
): Promise<CompleteVideoAssetResponseDto> => {
	if (!ID_PATTERN.test(assetId) || !input || typeof input !== 'object') {
		return { success: false, message: '素材确认参数无效' }
	}
	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		return { success: false, message: '请先登录' }
	}
	const body = input as { versionId?: unknown; uploadId?: unknown; parts?: unknown; size?: unknown }
	const assets = await selectDataFromMongoDB<Asset>(
		{ assetId, ownerUUID: uuid },
		{ assetId: 1, kind: 1, state: 1, bucket: 1, objectKey: 1, sourceVersion: 1, attempt: 1, startedAt: 1, sourceBucket: 1, sourceKey: 1, uploadId: 1, multipartUploadId: 1, multipartSize: 1 },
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
			if (asset.sourceBucket !== r2SourceBucket()) {
				return { success: false, message: '找不到可确认的 R2 分片上传会话' }
			}
			const head = await completeR2MultipartUpload(sourceKey, multipartUploadId, parts, plan.size)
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
					{ assetId, ownerUUID: uuid, kind: 'video', state: 'uploading', uploadId, multipartUploadId },
					{ $set: { state: 'queued', sourceSize: head.size, sourceEtag: head.etag, attempt: uploadId, manifestPrefix: `dash/${assetId}/${uploadId}/`, dispatchAttempts: 1, ...tiers } },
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
			return { success: false, message: '确认 R2 视频失败，请重试' }
		}
	}
	return await completeCoverUpload(asset, body.versionId, uuid)
}

/**
 * 检查投稿引用的 R2 素材归属，以及 COS 封面是否已生成。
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
	const assets = await selectDataFromMongoDB<Asset>({ assetId: { $in: ids }, kind: 'video', ownerUUID: uuid }, { assetId: 1 }, schemaInstance, collectionName, { session })
	if (!assets.success || assets.result?.length !== new Set(ids).size) {
		return false
	}
	const coverPrefix = `${mediaOrigin()}/covers/`
	if (submission.image === 'default' && process.env.VIDEO_DEFAULT_COVER) {
		return true
	}
	if (!submission.image.startsWith(coverPrefix) || !submission.image.endsWith('.jpg')) {
		return false
	}
	const coverId = submission.image.slice(coverPrefix.length, -4)
	if (!ID_PATTERN.test(coverId) || submission.image !== `${coverPrefix}${coverId}.jpg`) {
		return false
	}
	const cover = await selectDataFromMongoDB<Asset>({ assetId: coverId, kind: 'cover', ownerUUID: uuid, state: 'ready' }, { assetId: 1 }, schemaInstance, collectionName, { session })
	return cover.success && cover.result?.length === 1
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

	const assetsResult = await selectDataFromMongoDB<Asset>(
		{ assetId: { $in: ids }, kind: 'video', ownerUUID: uuid },
		{ assetId: 1, boundVideoId: 1 },
		schemaInstance,
		collectionName,
		{ session },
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
			{ videoId: boundVideoId, uploaderUUID: uuid },
			VideoSchema.schemaInstance,
			VideoSchema.collectionName,
			{ session },
		)
		if (videoCount.success && (videoCount.result ?? 0) > 0) {
			existingIds.push(boundVideoId)
		} else {
			staleIds.push(boundVideoId)
		}
	}

	if (existingIds.length) {
		const existingVideoId = existingIds[0]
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
				$or: [
					{ boundVideoId: { $exists: false } },
					{ boundVideoId: null },
					{ boundVideoId: { $in: staleIds } },
				],
			},
			{ $set: { boundVideoId: videoId } },
			schemaInstance,
			collectionName,
			{ session, preserveError: true },
		)
		if (!claimResult.success) {
			return { bound: false }
		}
	}
	return { bound: true }
}

/**
 * 为已发布 R2 清单的可见分 P 生成播放地址，并标记仍在处理的分辨率档位。
 * @param parts 稿件分 P 列表
 * @returns 保留顺序的播放器数据
 */
export const getVideoPartLinksService = async (parts: StoredVideoPart[]): Promise<VideoPartDto[]> => {
	const ids = parts.map(part => part.assetId).filter((id): id is string => Boolean(id))
	const readyAssets = new Map<string, { link: string; pendingTiers: VideoTierName[] }>()
	if (ids.length) {
		const assets = await selectDataFromMongoDB<Asset>(
			{ assetId: { $in: ids }, state: 'ready', kind: 'video' },
			{ assetId: 1, publishedManifestKey: 1, tiers: 1 },
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		if (!assets.success) {
			throw new Error('读取播放素材失败')
		}
		for (const asset of assets.result ?? []) {
			if (!asset.publishedManifestKey?.startsWith(`dash/${asset.assetId}/`)) {
				continue
			}
			const expires = Math.floor(Date.now() / 1000) + getTencentCdnUrlTtlSeconds()
			const token = createManifestGatewayToken(asset.assetId, expires)
			const origin = mediaOrigin(process.env.VIDEO_MANIFEST_ORIGIN || '')
			const link = `${origin}/video/asset/${asset.assetId}/manifest?e=${expires}&token=${token}`
			const pendingTiers = VIDEO_TIERS.filter(tier => {
				const state = asset.tiers?.[tier]?.state
				return state === 'queued' || state === 'processing'
			})
			readyAssets.set(asset.assetId, { link, pendingTiers })
		}
	}
	return parts.map(({ id, videoPartTitle, assetId }) => {
		const asset = assetId ? readyAssets.get(assetId) : undefined
		const pendingTiers = asset?.pendingTiers
		return {
			id,
			videoPartTitle,
			link: asset?.link || '',
			...(pendingTiers?.length ? { pendingTiers } : {}),
		}
	})
}

/**
 * 读取已发布主清单并生成带腾讯云 CDN Type D 分片签名的播放清单。
 * @param assetId 视频素材 ID
 * @param expires 清单网关过期时间
 * @param token 清单网关令牌
 * @returns 可播放 MPD 文本，不存在或鉴权失败时返回 undefined
 */
export const getSignedManifestService = async (assetId: string, expires: number, token: string): Promise<string | undefined> => {
	if (!ID_PATTERN.test(assetId) || !verifyManifestGatewayToken(assetId, expires, token)) { return undefined }
	const assets = await selectDataFromMongoDB<Asset>({ assetId, kind: 'video', state: 'ready' }, { publishedManifestKey: 1 }, schemaInstance, collectionName, { readPreference: 'primary' })
	const key = assets.result?.[0]?.publishedManifestKey
	if (!key?.startsWith(`dash/${assetId}/`)) { return undefined }
	const basePath = `/${key.slice(0, key.lastIndexOf('/') + 1)}`
	// 腾讯云 CDN Type D 使用十进制签发时刻 t，由 CDN 节点按控制台配置的 TTL 计算过期时间；
	// 用 expires - ttl 反推签发时刻并限制不超过当前时间，避免重复请求同一清单延长分片授权。
	const now = Math.floor(Date.now() / 1000)
	const issuedAt = Math.min(now, expires - getTencentCdnUrlTtlSeconds())
	if (issuedAt <= 0) { return undefined }
	return renderSignedManifest(await readR2Text(key), issuedAt, basePath)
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
