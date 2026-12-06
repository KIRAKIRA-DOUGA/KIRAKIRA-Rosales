import { createHash, randomBytes } from 'node:crypto'
import { InferSchemaType } from 'mongoose'
import { safeEqualString } from '../common/HashTool.js'
import { createR2TemporaryCredentials, requireEnvironmentVariable } from '../common/R2StorageTool.js'
import { BASE_VIDEO_TIER, CURRENT_VIDEO_TIERS, CurrentVideoTierName, isCurrentVideoTier, LEGACY_BASE_VIDEO_TIER } from '../common/VideoTier.js'
import { findOneAndUpdateWithOperators4MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { syncProgressiveManifest } from './VideoAssetService.js'

type Job = InferSchemaType<typeof VideoAssetJobSchema.schemaInstance>
const { schemaInstance, collectionName } = VideoAssetJobSchema
const assetSchema = VideoAssetSchema.schemaInstance
const assetCollection = VideoAssetSchema.collectionName
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/
const claimableJobs = (now: number) => ({
	$or: [
		{ state: 'queued' },
		{ state: 'failed', retryAt: { $lte: now } },
		{ state: 'processing', leaseUntil: { $lte: now } },
	],
})

/**
 * 从主节点检查现行档位是否有可以领取或回收的 Carbon 任务。
 * @returns 有可领取任务的档位，基础档优先
 */
export const listClaimableCarbonTiersService = async (): Promise<CurrentVideoTierName[]> => {
	const now = Date.now()
	const claimable = await Promise.all(CURRENT_VIDEO_TIERS.map(async tier => {
		const jobs = await selectDataFromMongoDB<Job>(
			{ ...claimableJobs(now), tier }, { jobId: 1 }, schemaInstance, collectionName,
			{ readPreference: 'primary' }, undefined, { page: 1, pageSize: 1 },
		)
		if (!jobs.success) {
			throw new Error(`查询 ${tier} 可领取任务失败`)
		}
		return Boolean(jobs.result?.length)
	}))
	return CURRENT_VIDEO_TIERS.filter((_tier, index) => claimable[index])
}

/**
 * 从主节点查询仍有 Carbon 持有未过期租约的档位，供调度器判断是否可以停止该档 Worker。
 * @returns 正在处理中的档位
 */
export const listLeasedCarbonTiersService = async (): Promise<CurrentVideoTierName[]> => {
	const now = Date.now()
	const leased = await Promise.all(CURRENT_VIDEO_TIERS.map(async tier => {
		const jobs = await selectDataFromMongoDB<Job>(
			{ state: 'processing', leaseUntil: { $gt: now }, tier }, { jobId: 1 }, schemaInstance, collectionName,
			{ readPreference: 'primary' }, undefined, { page: 1, pageSize: 1 },
		)
		if (!jobs.success) {
			throw new Error(`查询 ${tier} 处理中任务失败`)
		}
		return Boolean(jobs.result?.length)
	}))
	return CURRENT_VIDEO_TIERS.filter((_tier, index) => leased[index])
}

const authMatches = (value: string): boolean => {
	const secret = process.env.VIDEO_WORKER_SECRET || ''
	if (!secret || secret.length < 32) {
		return false
	}
	return safeEqualString(value, `Bearer ${secret}`)
}

const digest = (body: Record<string, unknown>): string => createHash('sha256').update(JSON.stringify(body)).digest('hex')
const validKey = (key: unknown, prefix: string): key is string => typeof key === 'string'
	&& key.startsWith(prefix) && !key.includes('..') && !key.includes('\\') && !key.split('/').some(part => !part)

const resultBody = (body: unknown): Record<string, unknown> | undefined => body && typeof body === 'object' ? body as Record<string, unknown> : undefined

const leasePayload = (job: Job): Record<string, unknown> => ({
	jobId: job.jobId,
	assetId: job.assetId,
	tier: job.tier,
	sourceKey: job.sourceKey,
	sourceSize: job.sourceSize,
	sourceEtag: job.sourceEtag,
	leaseId: job.leaseId,
	leaseUntil: job.leaseUntil,
	outputPrefix: job.outputPrefix,
})

const tryClaimCarbonJob = async (tier?: CurrentVideoTierName, preferredSourceKey?: string): Promise<Job | undefined> => {
	const now = Date.now()
	const eligibility = { ...claimableJobs(now), ...(tier ? { tier } : {}) }
	const candidates = await selectDataFromMongoDB<Job>(
		{ ...eligibility, ...(preferredSourceKey ? { sourceKey: preferredSourceKey } : {}) },
		{ jobId: 1, assetId: 1, uploadId: 1, tier: 1 },
		schemaInstance,
		collectionName,
		{ readPreference: 'primary' },
		{ createdAt: 1 },
	)
	for (const candidate of candidates.result || []) {
		const leaseId = randomBytes(16).toString('hex')
		const leaseUntil = now + 90_000
		const outputPrefix = `dash/${candidate.assetId}/${candidate.uploadId}/${candidate.tier}/${leaseId}/`
		const updated = await findOneAndUpdateWithOperators4MongoDB<Job>(
			{
				jobId: candidate.jobId,
				...eligibility,
			},
			{
				$set: { state: 'processing', leaseId, leaseUntil, outputPrefix, startedAt: now, updatedAt: now },
				$unset: { retryAt: 1 },
				$inc: { attempts: 1 },
			},
			schemaInstance,
			collectionName,
			{ readPreference: 'primary' },
		)
		if (updated.success && updated.result) {
			await findOneAndUpdateWithOperators4MongoDB<InferSchemaType<typeof VideoAssetSchema.schemaInstance>>(
				{ assetId: updated.result.assetId, kind: 'video', uploadId: updated.result.uploadId },
				{ $set: { [`tiers.${updated.result.tier}.state`]: 'processing', [`tiers.${updated.result.tier}.startedAt`]: now, [`tiers.${updated.result.tier}.updatedAt`]: now } },
				assetSchema,
				assetCollection,
			)
			return updated.result
		}
	}
	return undefined
}

/**
 * 领取一个 R2 视频分档任务并写入独占租约，优先使用 worker 已下载的原片。
 * @param body 可选的原片键提示 sourceKey
 * @param tierHint 可选的 X-Carbon-Tier 请求头值
 * @returns 200 和任务对象、204 或错误状态码
 */
export const claimCarbonJobService = async (body?: unknown, tierHint = ''): Promise<{ status: number; body?: Record<string, unknown> }> => {
	const tier = isCurrentVideoTier(tierHint) ? tierHint : undefined
	if (tierHint && !tier) {
		return { status: 400 }
	}
	const request = resultBody(body)
	const preferredSourceKeyValue = request?.sourceKey
	const preferredSourceKey = typeof preferredSourceKeyValue === 'string' ? preferredSourceKeyValue : undefined
	if (preferredSourceKeyValue !== undefined && (!preferredSourceKey
		|| !validKey(preferredSourceKey, 'source/')
		|| Buffer.byteLength(preferredSourceKey, 'utf8') > 1024
		|| preferredSourceKey.split('/').includes('.')
		|| Array.from(preferredSourceKey).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
		return { status: 400 }
	}
	// 原片提示只改变领取顺序。没有符合条件的同源任务时，继续领取队列中的其他任务。
	const preferred = preferredSourceKey ? await tryClaimCarbonJob(tier, preferredSourceKey) : undefined
	const claimed = preferred ?? await tryClaimCarbonJob(tier)
	return claimed ? { status: 200, body: leasePayload(claimed) } : { status: 204 }
}

/**
 * 延长仍然有效的 Carbon 任务租约。
 * @param body 任务 ID 和租约 ID
 * @returns 200、409 或参数错误状态码
 */
export const renewCarbonJobService = async (body: unknown): Promise<{ status: number; body?: Record<string, unknown> }> => {
	const value = resultBody(body)
	if (!value || typeof value.jobId !== 'string' || typeof value.leaseId !== 'string' || !IDENTIFIER.test(value.jobId) || !IDENTIFIER.test(value.leaseId)) {
		return { status: 400 }
	}
	const leaseUntil = Date.now() + 90_000
	const updated = await findOneAndUpdateWithOperators4MongoDB<Job>(
		{ jobId: value.jobId, leaseId: value.leaseId, state: 'processing', leaseUntil: { $gt: Date.now() } },
		{ $set: { leaseUntil, updatedAt: Date.now() } },
		schemaInstance,
		collectionName,
	)
	return updated.success ? { status: 200, body: { leaseUntil } } : { status: 409 }
}

const CARBON_CREDENTIAL_TTL_SECONDS = 3600

/**
 * 为仍然有效的租约签发 R2 临时凭证：只读当前任务原片、只写本次租约的 DASH 前缀。
 * Worker 不再持有长期 R2 密钥，凭证过期或租约结束后无法继续访问存储。
 * @param body 任务 ID 和租约 ID
 * @returns 200 和凭证、409 或参数错误状态码
 */
export const issueCarbonJobCredentialsService = async (body: unknown): Promise<{ status: number; body?: Record<string, unknown> }> => {
	const value = resultBody(body)
	if (!value || typeof value.jobId !== 'string' || typeof value.leaseId !== 'string' || !IDENTIFIER.test(value.jobId) || !IDENTIFIER.test(value.leaseId)) {
		return { status: 400 }
	}
	const current = await selectDataFromMongoDB<Job>(
		{ jobId: value.jobId, leaseId: value.leaseId, state: 'processing', leaseUntil: { $gt: Date.now() } },
		{ sourceKey: 1, outputPrefix: 1 },
		schemaInstance,
		collectionName,
		{ readPreference: 'primary' },
	)
	const job = current.result?.[0]
	if (!current.success || !job) {
		return { status: 409 }
	}
	if (!validKey(job.sourceKey, 'source/') || !job.outputPrefix || !validKey(`${job.outputPrefix}x`, 'dash/')) {
		return { status: 409 }
	}
	const source = createR2TemporaryCredentials({
		bucket: requireEnvironmentVariable('VIDEO_R2_SOURCE_BUCKET'),
		actions: ['GetObject', 'HeadObject'],
		objectPaths: [job.sourceKey],
		ttlSeconds: CARBON_CREDENTIAL_TTL_SECONDS,
	})
	const output = createR2TemporaryCredentials({
		bucket: requireEnvironmentVariable('VIDEO_R2_DASH_BUCKET'),
		actions: ['PutObject'],
		prefixPaths: [job.outputPrefix],
		ttlSeconds: CARBON_CREDENTIAL_TTL_SECONDS,
	})
	return { status: 200, body: { source, output } }
}

/**
 * 接收档位结果并以租约条件原子提交。
 * @param body worker 结果载荷
 * @returns 204、409 或参数错误状态码
 */
export const reportCarbonJobService = async (body: unknown): Promise<{ status: number }> => {
	const value = resultBody(body)
	if (!value || typeof value.jobId !== 'string' || typeof value.leaseId !== 'string' || !IDENTIFIER.test(value.jobId) || !IDENTIFIER.test(value.leaseId)) {
		return { status: 400 }
	}
	const status = value.status
	if (status !== 'ready' && status !== 'skipped' && status !== 'failed') {
		return { status: 400 }
	}
	const current = await selectDataFromMongoDB<Job>({ jobId: value.jobId }, {}, schemaInstance, collectionName, { readPreference: 'primary' })
	const job = current.result?.[0]
	if (!job) {
		return { status: 409 }
	}
	const isBaseTier = job.tier === BASE_VIDEO_TIER || job.tier === LEGACY_BASE_VIDEO_TIER
	const requestDigest = digest(value)
	if (job.resultDigest === requestDigest) {
		return { status: 204 }
	}
	if (job.state !== 'processing' || job.leaseId !== value.leaseId || !job.leaseUntil || job.leaseUntil <= Date.now()) {
		return { status: 409 }
	}
	const update: Record<string, unknown> = { state: status, resultDigest: requestDigest, updatedAt: Date.now(), leaseUntil: undefined }
	if (status === 'ready') {
		if (typeof value.durationMs !== 'number' || !Number.isSafeInteger(value.durationMs) || value.durationMs <= 0
			|| !validKey(value.manifestKey, job.outputPrefix || '') || !Array.isArray(value.objectKeys)
			// 单文件 DASH 的无声档位只有 1 个媒体文件 + 分档 MPD；旧版分片产物至少 3 个对象。
			|| value.objectKeys.length < 2 || value.objectKeys[value.objectKeys.length - 1] !== value.manifestKey || value.objectKeys.some(key => !validKey(key, job.outputPrefix || ''))) {
			return { status: 400 }
		}
		update.durationMs = value.durationMs
		update.manifestKey = value.manifestKey
		update.objectKeys = value.objectKeys
	} else if (status === 'skipped') {
		if (isBaseTier || value.reason !== 'source_resolution') {
			return { status: 400 }
		}
		update.error = { code: 'source_resolution', retryable: false }
	} else {
		if (!value.error || typeof value.error !== 'object' || typeof (value.error as Record<string, unknown>).code !== 'string') {
			return { status: 400 }
		}
		update.error = value.error
		if ((value.error as Record<string, unknown>).retryable === true && (job.attempts ?? 1) < 3) {
			update.retryAt = Date.now() + 60_000
		}
	}
	const saved = await findOneAndUpdateWithOperators4MongoDB<Job>(
		{ jobId: value.jobId, leaseId: value.leaseId, state: 'processing', leaseUntil: { $gt: Date.now() } },
		{ $set: update },
		schemaInstance,
		collectionName,
	)
	if (!saved.success || !saved.result) { return { status: 409 } }
	const tier = job.tier
	const tierState = status === 'ready' ? 'ready' : status === 'skipped' ? 'skipped' : 'failed'
	const assetUpdate: Record<string, unknown> = {
		[`tiers.${tier}.state`]: tierState,
		[`tiers.${tier}.updatedAt`]: Date.now(),
	}
	if (status === 'ready' && typeof value.durationMs === 'number' && isBaseTier) {
		assetUpdate.durationMs = value.durationMs
	}
	const assetResult = await findOneAndUpdateWithOperators4MongoDB<InferSchemaType<typeof VideoAssetSchema.schemaInstance>>(
		{ assetId: job.assetId, kind: 'video', uploadId: job.uploadId },
		{ $set: assetUpdate, $inc: { manifestRevision: 1 } },
		assetSchema,
		assetCollection,
	)
	if (assetResult.success && assetResult.result && status === 'ready') {
		await syncProgressiveManifest(job.assetId, job.uploadId, assetResult.result)
	}
	return { status: 204 }
}

/**
 * 校验 Carbon Bearer 凭证并路由任务操作。
 * @param bearer Authorization 请求头
 * @param action claim、renew、credentials 或 result
 * @param body 请求体
 * @param tierHint 领取时可选的 X-Carbon-Tier 请求头值
 * @returns HTTP 状态码及可选响应体
 */
export const updateCarbonJobService = async (bearer: string, action: string, body: unknown, tierHint = ''): Promise<{ status: number; body?: Record<string, unknown> }> => {
	if (!authMatches(bearer)) {
		return { status: 403 }
	}
	if (action === 'claim') {
		return claimCarbonJobService(body, tierHint)
	}
	if (action === 'renew') {
		return renewCarbonJobService(body)
	}
	if (action === 'result') {
		return reportCarbonJobService(body)
	}
	if (action === 'credentials') {
		return issueCarbonJobCredentialsService(body)
	}
	return { status: 404 }
}
