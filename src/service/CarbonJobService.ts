import { createHash, randomBytes } from 'node:crypto'
import { ClientSession, FilterQuery, InferSchemaType, PipelineStage } from 'mongoose'
import { safeEqualString } from '../common/HashTool.js'
import { issueCosCredentials } from '../common/CosStorageTool.js'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import { createR2TemporaryCredentials, reclaimSupersededDashLeases, requireEnvironmentVariable } from '../common/R2StorageTool.js'
import { BASE_VIDEO_TIER, CURRENT_VIDEO_TIERS, CurrentVideoTierName, isCurrentVideoTier, LEGACY_BASE_VIDEO_TIER } from '../common/VideoTier.js'
import { findOneAndUpdateWithOperators4MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VIDEO_JOB_CANCELLED, VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { syncProgressiveManifest } from './VideoAssetService.js'
import { logging } from './loggingService.js'

type Job = InferSchemaType<typeof VideoAssetJobSchema.schemaInstance>
const { schemaInstance, collectionName } = VideoAssetJobSchema
const assetSchema = VideoAssetSchema.schemaInstance
const assetCollection = VideoAssetSchema.collectionName
type Asset = InferSchemaType<typeof assetSchema>
const IDENTIFIER = /^[A-Za-z0-9_-]{1,128}$/
const MAX_JOB_ATTEMPTS = 3
const notCancelled = { 'error.code': { $ne: VIDEO_JOB_CANCELLED } }
const activeVideoAsset = { kind: 'video', reclaimAfter: null, reclaimStartedAt: null }
const activeJobAssetStages: PipelineStage[] = [
	{ $lookup: {
		from: assetCollection,
		localField: 'assetId',
		foreignField: 'assetId',
		let: { uploadId: '$uploadId' },
		pipeline: [{ $match: { ...activeVideoAsset, $expr: { $eq: ['$uploadId', '$$uploadId'] } } }],
		as: 'activeAsset',
	} },
	{ $match: { 'activeAsset.0': { $exists: true } } },
]
const claimableJobs = (now: number) => ({
	...notCancelled,
	$or: [
		{ state: 'queued' },
		{ state: 'failed', retryAt: { $lte: now } },
		{ state: 'processing', leaseUntil: { $lte: now }, attempts: { $not: { $gte: MAX_JOB_ATTEMPTS } } },
	],
})

/**
 * 从主节点检查现行档位是否有可以领取或回收的 Carbon 任务。
 * @returns 有可领取任务的档位，基础档优先
 */
export const listClaimableCarbonTiersService = async (): Promise<CurrentVideoTierName[]> => {
	const now = Date.now()
	const claimable = await Promise.all(CURRENT_VIDEO_TIERS.map(async tier => {
		const jobs = await selectDataByAggregateFromMongoDB(schemaInstance, collectionName, [
			{ $match: { ...claimableJobs(now), tier } },
			...activeJobAssetStages,
			{ $limit: 1 },
			{ $project: { jobId: 1 } },
		], { readPreference: 'primary' })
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

const isBaseTier = (tier: Job['tier']): boolean => tier === BASE_VIDEO_TIER || tier === LEGACY_BASE_VIDEO_TIER

const jobAssetFilter = ({ assetId, uploadId }: Pick<Job, 'assetId' | 'uploadId'>) => ({ assetId, uploadId, ...activeVideoAsset })

const hasActiveJobAsset = async (job: Pick<Job, 'assetId' | 'uploadId'>, session?: ClientSession): Promise<boolean> => {
	const assets = await selectDataFromMongoDB<Asset>(jobAssetFilter(job), { assetId: 1 }, assetSchema, assetCollection, {
		session, readPreference: 'primary', preserveError: true,
	})
	return Boolean(assets.result?.length)
}

const findActiveCarbonJob = async (where: FilterQuery<Job>, session?: ClientSession): Promise<Job | undefined> => {
	const jobs = await selectDataFromMongoDB<Job>({ ...where, ...notCancelled }, {}, schemaInstance, collectionName, {
		session, readPreference: 'primary', preserveError: true,
	})
	const job = jobs.result?.[0]
	return job && await hasActiveJobAsset(job, session) ? job : undefined
}

const leasedJobFilter = (jobId: string, leaseId: string) => ({
	jobId, leaseId, state: 'processing', leaseUntil: { $gt: Date.now() }, ...notCancelled,
})

const setAssetTierState = (job: Job, state: Job['state'], now: number, session: ClientSession) =>
	findOneAndUpdateWithOperators4MongoDB<Asset>(
		jobAssetFilter(job),
		{ $set: {
			[`tiers.${job.tier}.state`]: state,
			...(state === 'processing' ? { [`tiers.${job.tier}.startedAt`]: now } : {}),
			[`tiers.${job.tier}.updatedAt`]: now,
			updatedAt: now,
		} },
		assetSchema,
		assetCollection,
		{ session, preserveError: true },
	)

const tryClaimCarbonJob = async (tier: CurrentVideoTierName | { $in: CurrentVideoTierName[] }, supportsCos: boolean, preferredSourceKey?: string): Promise<Job | undefined> => {
	const now = Date.now()
	const eligibility = { ...claimableJobs(now), tier, ...(!supportsCos ? { storageProvider: { $ne: 'cos' } } : {}) }
	const candidates = await selectDataFromMongoDB<Job>(
		{ ...eligibility, ...(preferredSourceKey ? { sourceKey: preferredSourceKey } : {}) },
		{ jobId: 1, assetId: 1, uploadId: 1, tier: 1 },
		schemaInstance,
		collectionName,
		{ readPreference: 'primary' },
		{ createdAt: 1, jobId: 1 },
	)
	for (const candidate of candidates.result || []) {
		const claimed = await withMongoDBTransaction(async session => {
			if (!await hasActiveJobAsset(candidate, session)) { return undefined }
			const startedAt = Date.now()
			const leaseId = randomBytes(16).toString('hex')
			const leaseUntil = startedAt + 90_000
			const outputPrefix = `dash/${candidate.assetId}/${candidate.uploadId}/${candidate.tier}/${leaseId}/`
			const options = { session, preserveError: true }
			const updated = await findOneAndUpdateWithOperators4MongoDB<Job>(
				{ ...eligibility, jobId: candidate.jobId },
				{
					$set: { state: 'processing', leaseId, leaseUntil, outputPrefix, startedAt, updatedAt: startedAt },
					$unset: { retryAt: 1, error: 1, resultDigest: 1, outputCleanupAfter: 1 },
					$inc: { attempts: 1 },
				},
				schemaInstance, collectionName, options,
			)
			if (!updated.success || !updated.result) {
				return undefined
			}
			await setAssetTierState(updated.result, 'processing', startedAt, session)
			await findOneAndUpdateWithOperators4MongoDB<Asset>(
				{ ...jobAssetFilter(updated.result), state: 'queued' },
				{ $set: { state: 'processing', updatedAt: startedAt } }, assetSchema, assetCollection, options,
			)
			return updated.result
		})
		if (claimed) {
			return claimed
		}
	}
	return undefined
}

const parseCarbonTiers = (header: string): CurrentVideoTierName[] | undefined => {
	if (!header.trim()) {
		return [...CURRENT_VIDEO_TIERS]
	}
	const tiers = header.split(',').map(tier => tier.trim())
	return tiers.every(isCurrentVideoTier) ? [...new Set(tiers)] : undefined
}

/**
 * 领取一个活跃视频分档任务并写入独占租约，先处理允许的基础档，再尽量复用原片。
 * @param body 可选的原片键提示 sourceKey 和 COS 能力声明
 * @param tierHint 可选的 X-Carbon-Tier 请求头值
 * @returns 200 和任务对象、204 或错误状态码
 */
export const claimCarbonJobService = async (body?: unknown, tierHint = ''): Promise<{ status: number; body?: Record<string, unknown> }> => {
	const tiers = parseCarbonTiers(tierHint)
	if (!tiers) {
		return { status: 400 }
	}
	const request = resultBody(body)
	const supportsCos = request?.cos === true
	const preferredSourceKeyValue = request?.sourceKey
	const preferredSourceKey = typeof preferredSourceKeyValue === 'string' ? preferredSourceKeyValue : undefined
	if (preferredSourceKeyValue !== undefined && (!preferredSourceKey
		|| !validKey(preferredSourceKey, 'source/')
		|| Buffer.byteLength(preferredSourceKey, 'utf8') > 1024
		|| preferredSourceKey.split('/').includes('.')
		|| Array.from(preferredSourceKey).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) {
		return { status: 400 }
	}
	if (tiers.includes(BASE_VIDEO_TIER)) {
		const base = await tryClaimCarbonJob(BASE_VIDEO_TIER, supportsCos)
		if (base) { return { status: 200, body: leasePayload(base) } }
	}
	const remaining = tiers.filter(tier => tier !== BASE_VIDEO_TIER)
	if (preferredSourceKey && remaining.length > 0) {
		const preferred = await tryClaimCarbonJob({ $in: remaining }, supportsCos, preferredSourceKey)
		if (preferred) { return { status: 200, body: leasePayload(preferred) } }
	}
	for (const tier of remaining) {
		const claimed = await tryClaimCarbonJob(tier, supportsCos)
		if (claimed) { return { status: 200, body: leasePayload(claimed) } }
	}
	return { status: 204 }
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
	const { jobId, leaseId } = value
	return withMongoDBTransaction(async session => {
		if (!await findActiveCarbonJob(leasedJobFilter(jobId, leaseId), session)) { return { status: 409 } }
		const now = Date.now()
		const leaseUntil = now + 90_000
		const updated = await findOneAndUpdateWithOperators4MongoDB<Job>(
			leasedJobFilter(jobId, leaseId), { $set: { leaseUntil, updatedAt: now } },
			schemaInstance, collectionName, { session, preserveError: true },
		)
		return updated.success ? { status: 200, body: { leaseUntil } } : { status: 409 }
	})
}

/**
 * 释放被中断的任务租约，任务重新排队并归还本次领取次数。
 * @param body 任务 ID 和租约 ID
 * @returns 204、409 或参数错误状态码
 */
export const releaseCarbonJobService = async (body: unknown): Promise<{ status: number }> => {
	const value = resultBody(body)
	if (!value || typeof value.jobId !== 'string' || typeof value.leaseId !== 'string' || !IDENTIFIER.test(value.jobId) || !IDENTIFIER.test(value.leaseId)) {
		return { status: 400 }
	}
	const { jobId, leaseId } = value
	return withMongoDBTransaction(async session => {
		const where = { jobId, leaseId, state: 'processing', ...notCancelled }
		if (!await findActiveCarbonJob(where, session)) { return { status: 409 } }
		const now = Date.now()
		const released = await findOneAndUpdateWithOperators4MongoDB<Job>(
			where,
			{
				$set: { state: 'queued', updatedAt: now },
				$unset: { leaseId: 1, leaseUntil: 1, outputPrefix: 1 },
				$inc: { attempts: -1 },
			},
			schemaInstance, collectionName, { session, preserveError: true },
		)
		if (!released.result) {
			return { status: 409 }
		}
		await setAssetTierState(released.result, 'queued', now, session)
		return { status: 204 }
	})
}

const markBaseAssetFailed = async (job: Job, now: number, session: ClientSession): Promise<void> => {
	if (isBaseTier(job.tier)) {
		await findOneAndUpdateWithOperators4MongoDB<Asset>(
			{ ...jobAssetFilter(job), state: { $ne: 'ready' } },
			{ $set: { state: 'failed', updatedAt: now } },
			assetSchema, assetCollection, { session, preserveError: true },
		)
	}
}

/**
 * 回收已用尽领取次数且仍未回报的任务，并同步素材状态。
 * @param stillOwnsLease 检查本轮调度租约仍有效
 * @returns 完成回收的 Promise
 */
export const failExhaustedCarbonJobsService = async (stillOwnsLease: () => boolean): Promise<void> => {
	const now = Date.now()
	const expired = { state: 'processing', leaseUntil: { $lte: now }, attempts: { $gte: MAX_JOB_ATTEMPTS } }
	const candidates = await selectDataFromMongoDB<Job>(
		expired, { jobId: 1 }, schemaInstance, collectionName, { readPreference: 'primary' },
	)
	for (const { jobId } of candidates.result ?? []) {
		if (!stillOwnsLease()) { return }
		await withMongoDBTransaction(async session => {
			if (!stillOwnsLease()) { return }
			const updated = await findOneAndUpdateWithOperators4MongoDB<Job>(
				{ ...expired, jobId },
				{
					$set: { state: 'failed', error: { code: 'lease_exhausted', retryable: false }, updatedAt: now },
					$unset: { leaseUntil: 1, retryAt: 1 },
				},
				schemaInstance, collectionName, { session, preserveError: true },
			)
			if (updated.result) {
				await setAssetTierState(updated.result, 'failed', now, session)
				await markBaseAssetFailed(updated.result, now, session)
			}
		})
	}
}

const CARBON_CREDENTIAL_TTL_SECONDS = 3600
// 等待旧租约的写凭证过期，避免清理后仍可重建对象。
const OUTPUT_CLEANUP_DELAY_MS = CARBON_CREDENTIAL_TTL_SECONDS * 1000 + 5 * 60_000
const OUTPUT_CLEANUP_RETRY_MS = 10 * 60_000

/**
 * 为仍然有效的租约签发临时凭证：只读当前任务原片、只写本次租约的 DASH 前缀。
 * Worker 必须持有有效租约才能续领凭证。
 * @param body 任务 ID 和租约 ID
 * @returns 200 和凭证、409 或参数错误状态码
 */
export const issueCarbonJobCredentialsService = async (body: unknown): Promise<{ status: number; body?: Record<string, unknown> }> => {
	const value = resultBody(body)
	if (!value || typeof value.jobId !== 'string' || typeof value.leaseId !== 'string' || !IDENTIFIER.test(value.jobId) || !IDENTIFIER.test(value.leaseId)) {
		return { status: 400 }
	}
	const { jobId, leaseId } = value
	const job = await withMongoDBTransaction(session => findActiveCarbonJob(leasedJobFilter(jobId, leaseId), session), { readConcern: { level: 'snapshot' } })
	if (!job) {
		return { status: 409 }
	}
	if (!validKey(job.sourceKey, 'source/') || !job.outputPrefix || !validKey(`${job.outputPrefix}x`, 'dash/')) {
		return { status: 409 }
	}
	if (job.storageProvider === 'cos') {
		const bucket = requireEnvironmentVariable('VIDEO_COS_BUCKET')
		const region = requireEnvironmentVariable('VIDEO_COS_REGION')
		const [read, write] = await Promise.all([
			issueCosCredentials(bucket, region, job.sourceKey, ['GetObject', 'HeadObject'], CARBON_CREDENTIAL_TTL_SECONDS),
			issueCosCredentials(bucket, region, `${job.outputPrefix}*`, ['PutObject', 'InitiateMultipartUpload', 'UploadPart', 'CompleteMultipartUpload', 'AbortMultipartUpload'], CARBON_CREDENTIAL_TTL_SECONDS),
		])
		const stillLeased = await withMongoDBTransaction(session => findActiveCarbonJob(leasedJobFilter(jobId, leaseId), session), { readConcern: { level: 'snapshot' } })
		if (!stillLeased) { return { status: 409 } }
		const credentials = (value: typeof read) => ({
			accessKeyId: value.TmpSecretId,
			secretAccessKey: value.TmpSecretKey,
			sessionToken: value.SecurityToken,
			expiresAt: value.ExpiredTime * 1000,
		})
		return { status: 200, body: { storageProvider: 'cos', bucket, region, source: credentials(read), output: credentials(write) } }
	}
	const source = createR2TemporaryCredentials({
		bucket: requireEnvironmentVariable('VIDEO_R2_SOURCE_BUCKET'),
		actions: ['GetObject', 'HeadObject'],
		objectPaths: [job.sourceKey],
		ttlSeconds: CARBON_CREDENTIAL_TTL_SECONDS,
	})
	const output = createR2TemporaryCredentials({
		bucket: requireEnvironmentVariable('VIDEO_R2_DASH_BUCKET'),
		actions: ['PutObject', 'CreateMultipartUpload', 'UploadPart', 'CompleteMultipartUpload', 'AbortMultipartUpload'],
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
	const { jobId, leaseId } = value
	const job = await withMongoDBTransaction(session => findActiveCarbonJob({ jobId, leaseId }, session), { readConcern: { level: 'snapshot' } })
	if (!job) {
		return { status: 409 }
	}
	const baseTier = isBaseTier(job.tier)
	const requestDigest = digest(value)
	if (job.resultDigest === requestDigest) {
		return { status: 204 }
	}
	if (job.state !== 'processing' || !job.leaseUntil || job.leaseUntil <= Date.now()) {
		return { status: 409 }
	}
	const now = Date.now()
	const update: Record<string, unknown> = {
		state: status, resultDigest: requestDigest, outputCleanupAfter: now + OUTPUT_CLEANUP_DELAY_MS, updatedAt: now,
	}
	let permanentFailure = false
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
		if (baseTier || value.reason !== 'source_resolution') {
			return { status: 400 }
		}
		update.error = { code: 'source_resolution', retryable: false }
	} else {
		const error = resultBody(value.error)
		if (typeof error?.code !== 'string' || error.code === VIDEO_JOB_CANCELLED) {
			return { status: 400 }
		}
		permanentFailure = error.retryable !== true || (job.attempts ?? 1) >= MAX_JOB_ATTEMPTS
		update.error = { ...error, retryable: !permanentFailure }
		if (!permanentFailure) {
			update.retryAt = now + 60_000
		}
	}
	const result = await withMongoDBTransaction(async session => {
		const options = { session, preserveError: true }
		const active = await findActiveCarbonJob({ jobId, leaseId }, session)
		if (!active) { return { accepted: false } }
		if (active.resultDigest === requestDigest) { return { accepted: true } }
		const saved = await findOneAndUpdateWithOperators4MongoDB<Job>(
			leasedJobFilter(jobId, leaseId),
			{ $set: update, $unset: { leaseUntil: 1, ...('retryAt' in update ? {} : { retryAt: 1 }) } },
			schemaInstance, collectionName, options,
		)
		if (!saved.result) {
			return { accepted: false }
		}
		const assetResult = await findOneAndUpdateWithOperators4MongoDB<Asset>(
			jobAssetFilter(job),
			{
				$set: {
					[`tiers.${job.tier}.state`]: status,
					[`tiers.${job.tier}.updatedAt`]: now,
					updatedAt: now,
					...(status === 'ready' && baseTier ? { durationMs: value.durationMs } : {}),
				},
				$inc: { manifestRevision: 1 },
			},
			assetSchema, assetCollection, options,
		)
		if (permanentFailure) {
			await markBaseAssetFailed(job, now, session)
		}
		return { accepted: true, asset: assetResult.result }
	})
	if (!result.accepted) { return { status: 409 } }
	if (result.asset && status === 'ready' && !await syncProgressiveManifest(job.assetId, job.uploadId, result.asset)) {
		logging('WARN', 'DASH 主清单将在后台补写', undefined, { assetId: job.assetId, uploadId: job.uploadId }, { recordingLogs: false })
	}
	return { status: 204 }
}

/** 处理已到期的旧租约清理计划，暂时失败时保留重试时间。
 * @param stillOwnsLease 检查本轮调度租约仍有效
 * @returns 本批处理完成
 */
export const reconcileCarbonJobOutputsService = async (stillOwnsLease: () => boolean): Promise<void> => {
	const candidates = await selectDataByAggregateFromMongoDB<Job>(schemaInstance, collectionName, [
		{ $match: { outputCleanupAfter: { $lte: Date.now() }, ...notCancelled } },
		{ $sort: { outputCleanupAfter: 1 } },
		...activeJobAssetStages,
		{ $limit: 5 },
		{ $project: { jobId: 1, leaseId: 1, resultDigest: 1, outputCleanupAfter: 1 } },
	], { readPreference: 'primary' })
	for (const { jobId, leaseId, resultDigest, outputCleanupAfter } of candidates.result ?? []) {
		if (!stillOwnsLease()) { return }
		if (!leaseId || !resultDigest) { continue }
		const where = { jobId, leaseId, resultDigest }
		const retryAt = Date.now() + OUTPUT_CLEANUP_RETRY_MS
		const claimed = await findOneAndUpdateWithOperators4MongoDB<Job>(
			{ ...where, outputCleanupAfter }, { $set: { outputCleanupAfter: retryAt } },
			schemaInstance, collectionName, { preserveError: true },
		)
		const job = claimed.result
		if (!job) { continue }
		const isCurrent = async () => Boolean(await findActiveCarbonJob({ ...where, outputCleanupAfter: retryAt }))
		try {
			if (!await isCurrent()) { continue }
			await reclaimSupersededDashLeases(job.assetId, job.uploadId, job.tier, leaseId, job.storageProvider, isCurrent)
			if (await isCurrent()) {
				await findOneAndUpdateWithOperators4MongoDB<Job>(
					{ ...where, outputCleanupAfter: retryAt }, { $unset: { outputCleanupAfter: 1 } },
					schemaInstance, collectionName, { preserveError: true },
				)
			}
		} catch (error) {
			logging('WARN', '旧转码租约产物清理失败，稍后重试', error, { assetId: job.assetId, tier: job.tier }, { recordingLogs: false })
		}
	}
}

/**
 * 校验 Carbon Bearer 凭证并路由任务操作。
 * @param bearer Authorization 请求头
 * @param action claim、renew、release、credentials 或 result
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
	if (action === 'release') {
		return releaseCarbonJobService(body)
	}
	if (action === 'result') {
		return reportCarbonJobService(body)
	}
	if (action === 'credentials') {
		return issueCarbonJobCredentialsService(body)
	}
	return { status: 404 }
}
