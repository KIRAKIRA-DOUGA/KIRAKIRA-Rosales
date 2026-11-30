import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { ClientSession, InferSchemaType } from 'mongoose'
import COS from 'cos-nodejs-sdk-v5'
import { scf } from 'tencentcloud-sdk-nodejs-scf'
import { sts } from 'tencentcloud-sdk-nodejs-sts'
import { CompleteVideoAssetResponseDto, SelfVideoPartStatusDto, SelfVideoPublishStatus, UploadVideoRequestDto, VideoAssetUploadResponseDto, VideoPartDto, VideoTierName, VideoTierState } from '../controller/VideoControllerDto.js'
import { abortAndEndSession, commitAndEndSession, createAndStartSession } from '../common/MongoDBSessionTool.js'
import { countDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, insertData2MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'
import { checkUserTokenByUuidService, getUserUid } from './UserService.js'

const { schemaInstance, collectionName } = VideoAssetSchema
type Asset = InferSchemaType<typeof schemaInstance>
type Part = UploadVideoRequestDto['videoPart'][number]

const ID_PATTERN = /^[a-f0-9]{32}$/
const VIDEO_TIERS: readonly VideoTierName[] = ['480p', '720p', '1080p']
const MANIFEST_TIER_ORDER: readonly VideoTierName[] = ['1080p', '720p', '480p']
const STALE_PROCESSING_MS = 24 * 3600_000
const MAX_MANIFEST_SYNC_ROUNDS = 5

const usesCos = (uid: number): boolean => {
	const allowed = (process.env.VIDEO_COS_UPLOAD_UIDS || '').split(',').map(value => value.trim())
	return allowed.includes('*') || allowed.includes(String(uid))
}

const mediaOrigin = (origin = process.env.VIDEO_MEDIA_ORIGIN || ''): string => {
	const url = new URL(origin)
	if (url.protocol !== 'https:' || url.href !== `${url.origin}/`) {
		throw new Error('视频播放域名必须使用 HTTPS')
	}
	return url.origin
}

const isVideoTier = (value: unknown): value is VideoTierName =>
	value === '480p' || value === '720p' || value === '1080p'

const buildCosClient = (): COS =>
	new COS({
		SecretId: process.env.VIDEO_STS_SECRET_ID || '',
		SecretKey: process.env.VIDEO_STS_SECRET_KEY || '',
	})

const readCosObjectUtf8 = (cos: COS, bucket: string, region: string, key: string): Promise<string> =>
	new Promise((resolve, reject) => {
		cos.getObject({ Bucket: bucket, Region: region, Key: key }, (error, data) => {
			if (error) {
				reject(error)
				return
			}
			const body = data.Body
			if (typeof body === 'string') {
				resolve(body)
				return
			}
			if (Buffer.isBuffer(body)) {
				resolve(body.toString('utf-8'))
				return
			}
			reject(new Error(`读取 COS 对象文本失败: ${key}`))
		})
	})

const writeCosObjectUtf8 = (cos: COS, bucket: string, region: string, key: string, body: string, contentType: string): Promise<void> =>
	new Promise((resolve, reject) => {
		cos.putObject({ Bucket: bucket, Region: region, Key: key, Body: body, ContentType: contentType }, error => {
			if (error) {
				reject(error)
				return
			}
			resolve()
		})
	})

/**
 * 将多个单档子清单（manifest-<tier>.mpd）按从高到低画质顺序合成为一份主 MPD 清单。
 * @param tierManifests 各已就绪档位对应的 MPD 文本（必须包含 480p 基础档）
 * @returns 合并后的 MPEG-DASH 主清单 XML
 */
const mergeDashManifests = (tierManifests: Partial<Record<VideoTierName, string>>): string => {
	const baseManifest = tierManifests['480p']
	if (!baseManifest) {
		throw new Error('缺少 480p 基础档清单，无法合成主清单')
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

const dispatchVideoAssetJob = async (job: {
	assetId: string
	attempt: string
	sourceVersion: string
	sourceSize: number
	kind: 'video' | 'cover'
	tier?: VideoTierName
}): Promise<void> => {
	const secretId = process.env.VIDEO_STS_SECRET_ID
	const secretKey = process.env.VIDEO_STS_SECRET_KEY
	const functionName = process.env.VIDEO_SCF_FUNCTION_NAME
	if (!secretId || !secretKey || !functionName) {
		throw new Error('未配置 SCF 异步投递参数')
	}
	const client = new scf.v20180416.Client({
		credential: { secretId, secretKey },
		region: process.env.VIDEO_COS_REGION,
	})
	await client.Invoke({
		FunctionName: functionName,
		Namespace: process.env.VIDEO_SCF_NAMESPACE || 'default',
		Qualifier: process.env.VIDEO_SCF_QUALIFIER || '$LATEST',
		InvocationType: 'Event',
		ClientContext: JSON.stringify({ EventType: 'RosalesAssetJob', job }),
	})
}

const dispatchVideoTiersInParallel = async (params: {
	assetId: string
	attempt: string
	sourceVersion: string
	sourceSize: number
	tiers: readonly VideoTierName[]
}): Promise<void> => {
	const results = await Promise.allSettled(
		params.tiers.map(tier =>
			dispatchVideoAssetJob({
				assetId: params.assetId,
				attempt: params.attempt,
				sourceVersion: params.sourceVersion,
				sourceSize: params.sourceSize,
				kind: 'video',
				tier,
			}),
		),
	)
	results.forEach((result, index) => {
		if (result.status === 'rejected') {
			logging('ERROR', '异步投递视频分档任务失败', result.reason, {
				assetId: params.assetId,
				attempt: params.attempt,
				tier: params.tiers[index],
			}, { recordingLogs: false })
		}
	})
}

const syncProgressiveManifest = async (assetId: string, sourceVersion: string, attempt: string, initialAsset: Asset): Promise<boolean> => {
	const region = process.env.VIDEO_COS_REGION
	if (!region) {
		logging('ERROR', '合成 DASH 主清单失败，未配置 VIDEO_COS_REGION', undefined, { assetId })
		return false
	}
	const cos = buildCosClient()
	const manifestKey = `dash/${assetId}/${attempt}/manifest.mpd`
	let current: Asset | undefined = initialAsset

	for (let round = 0; round < MAX_MANIFEST_SYNC_ROUNDS; round++) {
		try {
			if (!current || current.sourceVersion !== sourceVersion || current.attempt !== attempt || !current.bucket) {
				return false
			}
			if (current.tiers?.['480p']?.state !== 'ready') {
				return true
			}
			const targetRevision = current.manifestRevision ?? 0
			const readyTiers = MANIFEST_TIER_ORDER.filter(tier => current?.tiers?.[tier]?.state === 'ready')
			const tierManifests: Partial<Record<VideoTierName, string>> = {}
			await Promise.all(
				readyTiers.map(async tier => {
					const key = `dash/${assetId}/${attempt}/manifest-${tier}.mpd`
					tierManifests[tier] = await readCosObjectUtf8(cos, current!.bucket!, region, key)
				}),
			)
			const mergedXml = mergeDashManifests(tierManifests)
			await writeCosObjectUtf8(cos, current.bucket, region, manifestKey, mergedXml, 'application/dash+xml')

			// 基础档已就绪且主清单写入 COS 后，再将顶层素材状态推进至 ready 并记录已同步版本。
			await findOneAndUpdateWithOperators4MongoDB<Asset>({
				assetId,
				kind: 'video',
				sourceVersion,
				attempt,
			}, {
				$set: {
					state: 'ready',
					manifestKey,
					...(current.durationMs ? { durationMs: current.durationMs } : {}),
				},
				$max: { manifestSyncedRevision: targetRevision },
			}, schemaInstance, collectionName)

			const latestQuery = await selectDataFromMongoDB<Asset>(
				{ assetId, sourceVersion, attempt },
				{ assetId: 1, bucket: 1, state: 1, sourceVersion: 1, attempt: 1, manifestKey: 1, durationMs: 1, manifestRevision: 1, manifestSyncedRevision: 1, tiers: 1 },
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
			logging('ERROR', '合成 DASH 主清单失败', error, { assetId, sourceVersion, attempt }, { recordingLogs: false })
			return false
		}
	}
	return true
}

/**
 * 给已登录的投稿人分配视频或封面对象，或为同一对象续签上传凭证。
 * @param uuid 当前会话 UUID
 * @param token 当前会话凭证
 * @param kind 上传的视频、封面或环境探测类型
 * @param previousId 断点续传时使用的原素材标识
 * @returns 上传服务提供商和单对象临时上传凭证
 */
export const issueVideoAssetUploadService = async (uuid: string, token: string, kind: unknown, previousId: unknown): Promise<VideoAssetUploadResponseDto> => {
	if ((kind !== 'video' && kind !== 'cover' && kind !== 'provider') || (previousId !== undefined && (typeof previousId !== 'string' || !ID_PATTERN.test(previousId)))) {
		return { success: false, message: '素材上传参数无效' }
	}
	if (!(await checkUserTokenByUuidService(uuid, token)).success) {
		return { success: false, message: '请先登录' }
	}
	const uid = await getUserUid(uuid)
	if (!uid) {
		return { success: false, message: '找不到投稿账号' }
	}
	if (kind === 'provider') {
		return { success: true, provider: usesCos(uid) ? 'cos' : 'cloudflare' }
	}
	if (!previousId && !usesCos(uid)) {
		return { success: true, provider: 'cloudflare' }
	}
	const assetId = typeof previousId === 'string' ? previousId : randomBytes(16).toString('hex')
	const key = `source/${kind}/${assetId}`
	const region = process.env.VIDEO_COS_REGION
	const bucket = process.env.VIDEO_COS_BUCKET
	const appId = bucket?.match(/-(\d+)$/)?.[1]
	const secretId = process.env.VIDEO_STS_SECRET_ID
	const secretKey = process.env.VIDEO_STS_SECRET_KEY
	try {
		if (!region || !appId || !secretId || !secretKey) {
			throw new Error('未配置视频上传桶或 STS')
		}
		if (previousId) {
			const previous = await selectDataFromMongoDB<Asset>({ assetId, ownerUUID: uuid, kind }, { state: 1, sourceVersion: 1 }, schemaInstance, collectionName, { readPreference: 'primary' })
			if (!previous.result?.length) {
				return { success: false, message: '无法续签该素材' }
			}
			if (previous.result[0].state !== 'uploading') {
				return { success: true, provider: 'cos', assetId, uploaded: true, versionId: previous.result[0].sourceVersion }
			}
		}
		const client = new sts.v20180813.Client({ credential: { secretId, secretKey }, region })
		const resource = `qcs::cos:${region}:uid/${appId}:${bucket}/${key}`
		const action = ['HeadObject', 'PutObject', 'PostObject', 'InitiateMultipartUpload', 'ListMultipartUploads', 'ListParts', 'UploadPart', 'CompleteMultipartUpload', 'AbortMultipartUpload'].map(name => `name/cos:${name}`)
		const policy = {
			version: '2.0',
			statement: [
				{ effect: 'allow', action, resource: [resource] },
			],
		}
		const startTime = Math.floor(Date.now() / 1000)
		const { Credentials, ExpiredTime } = await client.GetFederationToken({ Name: 'RosalesUpload', Policy: encodeURIComponent(JSON.stringify(policy)), DurationSeconds: 1800 })
		if (!Credentials?.TmpSecretId || !Credentials.TmpSecretKey || !Credentials.Token || !ExpiredTime) {
			throw new Error('STS 未返回完整凭证')
		}
		const image = kind === 'cover' ? `${mediaOrigin()}/covers/${assetId}.jpg` : undefined
		if (!previousId) {
			const inserted = await insertData2MongoDB<Asset>({
				assetId,
				ownerUUID: uuid,
				kind,
				state: 'uploading',
				bucket,
				objectKey: key,
				dispatchAttempts: 0,
				manifestRevision: 0,
				manifestSyncedRevision: 0,
			}, schemaInstance, collectionName)
			if (!inserted.success) {
				throw new Error('登记素材失败')
			}
		}
		return {
			success: true,
			provider: 'cos',
			assetId,
			region,
			bucket,
			key,
			image,
			authorization: {
				TmpSecretId: Credentials.TmpSecretId,
				TmpSecretKey: Credentials.TmpSecretKey,
				SecurityToken: Credentials.Token,
				StartTime: startTime,
				ExpiredTime,
			},
		}
	} catch (error) {
		// SDK 错误可能带有请求上下文，日志只记录错误类型。
		logging('ERROR', '获取视频上传凭证失败', undefined, { assetId, reason: error instanceof Error ? error.name : 'unknown' })
		return { success: false, message: '获取素材上传凭证失败' }
	}
}

/**
 * 确认 COS 素材的具体版本，校验对象后写入转码任务并并发异步投递转码容器。
 * @param assetId 素材 ID
 * @param versionId COS 对象版本 ID
 * @param uuid 当前用户 UUID
 * @param token 当前用户会话凭证
 * @returns 素材确认和任务入队结果
 */
export const completeVideoAssetService = async (assetId: string, versionId: unknown, uuid: string, token: string): Promise<CompleteVideoAssetResponseDto> => {
	if (!ID_PATTERN.test(assetId) || typeof versionId !== 'string' || !versionId || versionId === 'null' || versionId.length > 200) {
		return { success: false, message: '素材版本无效' }
	}
	if (!uuid || !token || !(await checkUserTokenByUuidService(uuid, token)).success) {
		return { success: false, message: '请先登录' }
	}
	const assets = await selectDataFromMongoDB<Asset>(
		{ assetId, ownerUUID: uuid },
		{ assetId: 1, ownerUUID: 1, kind: 1, state: 1, bucket: 1, objectKey: 1, sourceVersion: 1, sourceSize: 1, attempt: 1, dispatchAttempts: 1, tiers: 1 },
		schemaInstance,
		collectionName,
		{ readPreference: 'primary' },
	)
	const asset = assets.result?.[0]
	if (!assets.success || !asset || !asset.bucket || !asset.objectKey || (asset.kind !== 'video' && asset.kind !== 'cover')) {
		return { success: false, message: '找不到可确认的素材' }
	}
	const region = process.env.VIDEO_COS_REGION
	if (!region) {
		return { success: false, message: '未配置视频存储地域' }
	}
	const cos = buildCosClient()
	let head: COS.HeadObjectResult
	try {
		head = await new Promise<COS.HeadObjectResult>((resolve, reject) => {
			cos.headObject({ Bucket: asset.bucket!, Region: region, Key: asset.objectKey!, VersionId: versionId } as COS.HeadObjectParams & { VersionId: string }, (error, result) => {
				if (error) {
					reject(error)
					return
				}
				resolve(result)
			})
		})
	} catch {
		return { success: false, message: '找不到指定的 COS 对象版本' }
	}
	const returnedVersion = head.VersionId || head.headers?.['x-cos-version-id'] || head.headers?.['x-cos-versionid']
	const sourceSize = Number(head.headers?.['content-length'])
	if (!returnedVersion || returnedVersion !== versionId || !Number.isSafeInteger(sourceSize) || sourceSize <= 0) {
		return { success: false, message: 'COS 对象版本或文件大小校验失败' }
	}

	if (asset.sourceVersion === versionId && asset.attempt) {
		if (asset.kind === 'cover') {
			if (asset.state === 'queued' || asset.state === 'failed') {
				void dispatchVideoAssetJob({ assetId, attempt: asset.attempt, sourceVersion: versionId, sourceSize, kind: 'cover' })
					.catch(error => logging('ERROR', '重试投递封面任务失败', error, undefined, { recordingLogs: false }))
			}
			return { success: true, message: '素材版本已确认', queued: true, attempt: asset.attempt }
		}

		const tiersToRetry = VIDEO_TIERS.filter(tier => {
			const tierState = asset.tiers?.[tier]?.state
			if (!tierState) {
				return asset.state !== 'ready'
			}
			return tierState === 'queued' || tierState === 'failed'
		})
		if (tiersToRetry.length > 0) {
			const now = Date.now()
			const tierResetSets: Record<string, string | number> = {
				dispatchAttempts: (asset.dispatchAttempts || 0) + 1,
			}
			for (const tier of tiersToRetry) {
				tierResetSets[`tiers.${tier}.state`] = 'queued'
				tierResetSets[`tiers.${tier}.updatedAt`] = now
			}
			await findOneAndUpdateWithOperators4MongoDB<Asset>({
				assetId,
				ownerUUID: uuid,
				sourceVersion: versionId,
				attempt: asset.attempt,
			}, { $set: tierResetSets }, schemaInstance, collectionName)
			void dispatchVideoTiersInParallel({
				assetId,
				attempt: asset.attempt,
				sourceVersion: versionId,
				sourceSize,
				tiers: tiersToRetry,
			})
		}
		return { success: true, message: '素材版本已确认', queued: true, attempt: asset.attempt }
	}

	const attempt = randomBytes(16).toString('hex')
	const now = Date.now()
	let session: ClientSession | undefined
	try {
		session = await createAndStartSession()
		const nextUpdate: Record<string, unknown> = {
			state: 'queued',
			sourceVersion: versionId,
			sourceSize,
			attempt,
			dispatchAttempts: (asset.dispatchAttempts || 0) + 1,
		}
		if (asset.kind === 'video') {
			nextUpdate.tiers = {
				'480p': { state: 'queued', updatedAt: now },
				'720p': { state: 'queued', updatedAt: now },
				'1080p': { state: 'queued', updatedAt: now },
			}
		}
		const updated = await findOneAndUpdateWithOperators4MongoDB<Asset>({
			assetId,
			ownerUUID: uuid,
			state: { $in: ['uploading', 'queued', 'failed'] },
		}, { $set: nextUpdate }, schemaInstance, collectionName, { session, preserveError: true })
		if (!updated.success) {
			await abortAndEndSession(session)
			session = undefined
			return { success: false, message: '素材已经被其他任务确认' }
		}
		await commitAndEndSession(session)
		session = undefined

		if (asset.kind === 'cover') {
			void dispatchVideoAssetJob({ assetId, attempt, sourceVersion: versionId, sourceSize, kind: 'cover' })
				.catch(error => logging('ERROR', '异步投递封面任务失败，可重试确认接口', error, undefined, { recordingLogs: false }))
		} else {
			void dispatchVideoTiersInParallel({
				assetId,
				attempt,
				sourceVersion: versionId,
				sourceSize,
				tiers: VIDEO_TIERS,
			})
		}
		return { success: true, message: '素材版本已确认并加入转码队列', queued: true, attempt }
	} catch (error) {
		logging('ERROR', '确认素材版本失败', error, undefined, { recordingLogs: false })
		return { success: false, message: '确认素材版本失败，请重试' }
	} finally {
		if (session) {
			if (session.inTransaction()) {
				await abortAndEndSession(session).catch(err => logging('ERROR', '回滚素材确认事务失败', err, undefined, { recordingLogs: false }))
			} else {
				await session.endSession().catch(err => logging('ERROR', '关闭素材确认会话失败', err, undefined, { recordingLogs: false }))
			}
		}
	}
}

/**
 * 在投稿或编辑事务中验证所有 COS 素材的归属，同时执行新旧上传入口的灰度策略。
 * @param submission 本次投稿
 * @param uuid 已验证的投稿人 UUID
 * @param uid 已验证的投稿人 UID
 * @param session 投稿事务
 * @returns 素材能否用于本次投稿
 */
export const validateVideoAssetsService = async (submission: UploadVideoRequestDto, uuid: string, uid: number, session: ClientSession): Promise<boolean> => {
	const ids = submission.videoPart.map(part => part.assetId)
	if (!ids.some(Boolean)) {
		return !usesCos(uid)
	}
	if (ids.some(id => !id || !ID_PATTERN.test(id))) {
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
	const cover = await selectDataFromMongoDB<Asset>({ assetId: coverId, kind: 'cover', ownerUUID: uuid }, { assetId: 1 }, schemaInstance, collectionName, { session })
	return cover.success && cover.result?.length === 1
}

/**
 * 在投稿事务中将视频素材原子绑定到新稿件，防止同一素材重复生成稿件
 * @param submission 本次投稿
 * @param uuid 已验证的投稿人 UUID
 * @param videoId 新稿件的 KVID
 * @param session 投稿事务
 * @returns 绑定结果；素材已全部绑定到同一个仍存在的稿件时返回该稿件 KVID
 */
export const bindVideoAssetsService = async (submission: Pick<UploadVideoRequestDto, 'videoPart'>, uuid: string, videoId: number, session: ClientSession): Promise<{ bound: true } | { bound: false; existingVideoId?: number }> => {
	const ids = [...new Set(submission.videoPart.map(part => part.assetId).filter((id): id is string => Boolean(id)))]
	if (!ids.length) {
		return { bound: true }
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
 * 将已验证可见的分 P 转换为播放地址，未完成的素材在审核或预览时显示空链接，并附带仍在转码的分辨率档位。
 * @param parts 稿件分 P 列表
 * @returns 保留顺序的播放器数据
 */
export const getVideoPartLinksService = async (parts: Part[]): Promise<VideoPartDto[]> => {
	const ids = parts.map(part => part.assetId).filter((id): id is string => Boolean(id))
	const ready = new Map<string, { link: string; pendingTiers: VideoTierName[] }>()
	if (ids.length) {
		const assets = await selectDataFromMongoDB<Asset>({ assetId: { $in: ids }, state: 'ready', kind: 'video' }, { assetId: 1, manifestKey: 1, tiers: 1 }, schemaInstance, collectionName, { readPreference: 'primary' })
		if (!assets.success) {
			throw new Error('读取播放素材失败')
		}
		const secret = process.env.VIDEO_PLAYBACK_SECRET
		if (!secret || Buffer.byteLength(secret) < 32) {
			throw new Error('未配置视频播放密钥')
		}
		const expires = Math.floor(Date.now() / 1000) + 3600
		for (const asset of assets.result ?? []) {
			const scope = asset.manifestKey?.match(/^dash\/([a-f0-9]{32}\/[a-f0-9]{32})\/manifest\.mpd$/)?.[1]
			if (!scope || !scope.startsWith(`${asset.assetId}/`)) {
				throw new Error('素材清单路径无效')
			}
			const signature = createHmac('sha256', secret).update(`${expires}/${scope}`).digest('hex')
			const link = `${mediaOrigin(process.env.VIDEO_MANIFEST_ORIGIN || '')}/p/${expires}.${signature}/${scope}/manifest.mpd`
			const pendingTiers = VIDEO_TIERS.filter(tier => asset.tiers?.[tier]?.state === 'queued' || asset.tiers?.[tier]?.state === 'processing')
			ready.set(asset.assetId, { link, pendingTiers })
		}
	}
	return parts.map(({ id, videoPartTitle, link, assetId }) => {
		const asset = assetId ? ready.get(assetId) : undefined
		const pendingTiers = asset?.pendingTiers ?? []
		return {
			id,
			videoPartTitle,
			link: assetId ? asset?.link || '' : link || '',
			...(pendingTiers.length > 0 ? { pendingTiers } : {}),
		}
	})
}

/**
 * 批量聚合创作者本人名下稿件的转码、高清分档与审核状态。
 * @param videos 创作者上传的原始稿件记录列表
 * @param ownerUuid 已校验的创作者私有 UUID
 * @returns 按原顺序对齐的稿件状态摘要列表
 */
export const summarizeCreatorVideoStatusService = async (
	videos: { videoPart: (Part & { pendingReview?: boolean })[]; coverAssetId?: string | null; pendingReview: boolean }[],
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
		const cosPartReadyTiersList: VideoTierName[][] = []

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
				for (const tier of VIDEO_TIERS) {
					const tierState = asset.tiers[tier]?.state as VideoTierState | undefined
					if (tierState) {
						tiersObj[tier] = tierState
						if (tierState === 'ready') {
							readyTiers.push(tier)
						}
						if (partState === 'ready' && tier !== '480p' && (tierState === 'queued' || tierState === 'processing')) {
							hdPending = true
						}
					}
				}
			}
			if (readyTiers.length > 0) {
				cosPartReadyTiersList.push(readyTiers)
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

		const readyTiers = cosPartReadyTiersList.length > 0
			? VIDEO_TIERS.filter(tier => cosPartReadyTiersList.every(list => list.includes(tier)))
			: []

		return {
			publishStatus,
			hdPending,
			readyPartCount,
			totalPartCount: video.videoPart.length,
			readyTiers,
			partStatuses,
			pendingPartCount: video.pendingReview ? 0 : video.videoPart.filter(part => part.pendingReview === true).length,
		}
	})
}

/**
 * 原子领取素材任务或确认本次执行结果；支持多分辨率分档并发汇报并渐进式合成主清单。
 * @param bearer 云函数回调凭证
 * @param body 经过 HTTPS 传输的任务状态载荷
 * @returns HTTP 状态码（200 生效，204 表示幂等跳过或已被其他实例领取，400/403 表示参数或鉴权异常）
 */
export const updateVideoAssetJobService = async (bearer: string, body: unknown): Promise<number> => {
	const secret = process.env.VIDEO_WORKER_SECRET
	const digest = (value: string) => createHash('sha256').update(value).digest()
	if (!secret || secret.length < 32 || !timingSafeEqual(digest(bearer), digest(`Bearer ${secret}`))) {
		return 403
	}
	if (!body || typeof body !== 'object') {
		return 400
	}
	const { assetId, sourceVersion, attempt, action, kind, tier } = body as Record<string, unknown>
	if (typeof assetId !== 'string' || !ID_PATTERN.test(assetId) || typeof attempt !== 'string' || !ID_PATTERN.test(attempt) || typeof sourceVersion !== 'string' || !sourceVersion.length || sourceVersion.length > 1024 || (kind !== 'video' && kind !== 'cover')) {
		return 400
	}

	const now = Date.now()
	if (kind === 'cover') {
		if (action === 'claim') {
			const result = await findOneAndUpdateWithOperators4MongoDB<Asset>({
				assetId,
				kind,
				$or: [
					{ state: 'queued', sourceVersion },
					{ state: 'failed', sourceVersion },
					{ state: 'processing', sourceVersion, startedAt: { $lt: now - STALE_PROCESSING_MS } },
				],
			}, { $set: { state: 'processing', sourceVersion, attempt, startedAt: now } }, schemaInstance, collectionName)
			return result.success ? 200 : 204
		}
		if (action !== 'ready' && action !== 'failed') {
			return 400
		}
		const result = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{ assetId, kind, sourceVersion, attempt, state: 'processing' },
			{ $set: { state: action } },
			schemaInstance,
			collectionName,
		)
		return result.success ? 200 : 204
	}

	if (!isVideoTier(tier)) {
		return 400
	}

	if (action === 'claim') {
		const claimResult = await findOneAndUpdateWithOperators4MongoDB<Asset>({
			assetId,
			kind: 'video',
			sourceVersion,
			attempt,
			$or: [
				{ [`tiers.${tier}.state`]: 'queued' },
				{ [`tiers.${tier}.state`]: 'failed' },
				{ [`tiers.${tier}.state`]: 'processing', [`tiers.${tier}.startedAt`]: { $lt: now - STALE_PROCESSING_MS } },
			],
		}, {
			$set: {
				[`tiers.${tier}.state`]: 'processing',
				[`tiers.${tier}.startedAt`]: now,
				[`tiers.${tier}.updatedAt`]: now,
			},
		}, schemaInstance, collectionName)
		if (!claimResult.success || !claimResult.result) {
			return 204
		}
		if (claimResult.result.state === 'queued' || claimResult.result.state === 'failed') {
			await findOneAndUpdateWithOperators4MongoDB<Asset>({
				assetId,
				kind: 'video',
				sourceVersion,
				attempt,
				state: { $in: ['queued', 'failed'] },
			}, { $set: { state: 'processing', startedAt: now } }, schemaInstance, collectionName)
		}
		return 200
	}

	if (action !== 'ready' && action !== 'skipped' && action !== 'failed') {
		return 400
	}
	if (action === 'skipped' && tier === '480p') {
		return 400
	}

	const durationMs = 'durationMs' in body ? body.durationMs : undefined
	if (action === 'ready' && (typeof durationMs !== 'number' || !Number.isSafeInteger(durationMs) || durationMs <= 0)) {
		return 400
	}

	const setFields: Record<string, unknown> = {
		[`tiers.${tier}.state`]: action,
		[`tiers.${tier}.updatedAt`]: now,
	}
	if (action === 'ready' && tier === '480p') {
		setFields.durationMs = durationMs
		setFields.manifestKey = `dash/${assetId}/${attempt}/manifest.mpd`
	}

	const tierUpdated = await findOneAndUpdateWithOperators4MongoDB<Asset>({
		assetId,
		kind: 'video',
		sourceVersion,
		attempt,
		[`tiers.${tier}.state`]: 'processing',
	}, {
		$set: setFields,
		$inc: { manifestRevision: 1 },
	}, schemaInstance, collectionName)

	if (!tierUpdated.success || !tierUpdated.result) {
		if (action === 'ready') {
			const existingQuery = await selectDataFromMongoDB<Asset>(
				{ assetId, kind: 'video', sourceVersion, attempt, [`tiers.${tier}.state`]: 'ready' },
				{ assetId: 1, bucket: 1, state: 1, sourceVersion: 1, attempt: 1, manifestKey: 1, durationMs: 1, manifestRevision: 1, manifestSyncedRevision: 1, tiers: 1 },
				schemaInstance,
				collectionName,
				{ readPreference: 'primary' },
			)
			const existing = existingQuery.result?.[0]
			if (existing && existing.tiers?.['480p']?.state === 'ready' && (existing.manifestSyncedRevision ?? 0) < (existing.manifestRevision ?? 0)) {
				const synced = await syncProgressiveManifest(assetId, sourceVersion, attempt, existing)
				return synced ? 200 : 500
			}
		}
		return 204
	}

	if (action === 'failed' && tier === '480p') {
		await findOneAndUpdateWithOperators4MongoDB<Asset>({
			assetId,
			kind: 'video',
			sourceVersion,
			attempt,
			state: { $in: ['queued', 'processing'] },
		}, { $set: { state: 'failed' } }, schemaInstance, collectionName)
		return 200
	}

	if (action === 'ready') {
		const synced = await syncProgressiveManifest(assetId, sourceVersion, attempt, tierUpdated.result)
		if (!synced) {
			return 500
		}
	}

	return 200
}
