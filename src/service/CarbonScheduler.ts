import { randomUUID } from 'node:crypto'
import { MongoServerError } from 'mongodb'
import { InferSchemaType } from 'mongoose'
import { type CurrentVideoTierName } from '../common/VideoTier.js'
import { findOneAndUpdateWithOperators4MongoDB } from '../dbPool/DbClusterPool.js'
import { SchedulerLeaseSchema } from '../dbPool/schema/SchedulerLeaseSchema.js'
import { failExhaustedCarbonJobsService, listClaimableCarbonTiersService, listLeasedCarbonTiersService } from './CarbonJobService.js'
import { reconcileVideoManifestsService } from './VideoAssetService.js'
import { logging } from './loggingService.js'

const POLL_MS = 15_000
const ERROR_RETRY_MS = 60_000
const SCHEDULER_LEASE_MS = 45_000
const CLUSTER_REQUEST_TIMEOUT_MS = 15_000
const ACTIVE_STATES = new Set(['pending', 'deploying', 'running'])
const CARBON_GROUPS = [
	{ suffix: '540p-720p', tiers: ['540p', '720p'] },
	{ suffix: '1080p', tiers: ['1080p'] },
] as const satisfies readonly { suffix: string; tiers: readonly CurrentVideoTierName[] }[]

type ClusterConfig = {
	apiKey: string;
	apiKeyHeader: string;
	groupsUrl: string;
	groupPrefix: string;
	maxWorkers: number;
}

const loadConfig = (): ClusterConfig | undefined => {
	const apiKey = process.env.CARBON_CLUSTER_API_KEY?.trim()
	const apiKeyHeader = process.env.CARBON_CLUSTER_API_KEY_HEADER?.trim() || ''
	const apiUrl = process.env.CARBON_CLUSTER_API_URL?.trim()
	const project = process.env.CARBON_CLUSTER_PROJECT?.trim()
	const groupPrefix = process.env.CARBON_CLUSTER_GROUP_PREFIX?.trim() || 'kirakira-carbon'
	const maxWorkers = process.env.CARBON_CLUSTER_MAX_WORKERS?.trim() || '2'
	if (!apiKey && !apiUrl && !project) {
		return undefined
	}
	const namePattern = /^[a-z][a-z0-9-]{0,61}[a-z0-9]$/
	let url: URL | undefined
	try {
		url = apiUrl ? new URL(apiUrl) : undefined
	} catch {
		url = undefined
	}
	if (!apiKey || !/^[A-Za-z0-9-]{1,64}$/.test(apiKeyHeader) || !url || url.protocol !== 'https:' || !project || !namePattern.test(project) || !namePattern.test(`${groupPrefix}-540p-720p`)) {
		throw new Error('请完整配置 CARBON_CLUSTER_API_KEY、CARBON_CLUSTER_API_KEY_HEADER、CARBON_CLUSTER_API_URL 和 CARBON_CLUSTER_PROJECT')
	}
	if (!/^[1-2]$/.test(maxWorkers)) {
		throw new Error('CARBON_CLUSTER_MAX_WORKERS 必须为 1 到 2 的整数')
	}
	return {
		apiKey,
		apiKeyHeader,
		groupsUrl: `${url.href.replace(/\/+$/, '')}/projects/${project}/containers`,
		groupPrefix,
		maxWorkers: Number(maxWorkers),
	}
}

const clusterRequest = async (config: ClusterConfig, method: string, path: string): Promise<Response> => fetch(`${config.groupsUrl}/${path}`, {
	method,
	headers: { [config.apiKeyHeader]: config.apiKey },
	redirect: 'error',
	signal: AbortSignal.timeout(CLUSTER_REQUEST_TIMEOUT_MS),
})

const acquireSchedulerLease = async (ownerId: string): Promise<number> => {
	const { schemaInstance, collectionName } = SchedulerLeaseSchema
	const now = Date.now()
	const leaseUntil = now + SCHEDULER_LEASE_MS
	try {
		const lease = await findOneAndUpdateWithOperators4MongoDB<InferSchemaType<typeof schemaInstance>>(
			{ name: 'carbon', $or: [{ ownerId }, { leaseUntil: { $lte: now } }] },
			{ $set: { ownerId, leaseUntil } },
			schemaInstance, collectionName, { upsert: true, preserveError: true },
		)
		return lease.result?.leaseUntil ?? 0
	} catch (error) {
		// 其他实例持有有效租约时，upsert 会触发名称唯一索引冲突。
		if (error instanceof MongoServerError && error.code === 11000) {
			return 0
		}
		throw error
	}
}

/**
 * 按容器组覆盖的所有档位汇总队列与租约，启停预先创建的 GPU 容器组。
 * @param config 集群 API、容器组前缀和并发上限
 * @param claimableTiers 当前有可领取任务的档位
 * @param leasedTiers 当前仍有压制节点持有有效租约的档位
 * @param canChangeGroup 调度租约是否还足以完成一次集群 API 调用
 * @returns 仍有容器组处于运行或部署中时返回 true
 */
export const reconcileCarbonGroups = async (
	config: ClusterConfig,
	claimableTiers: readonly CurrentVideoTierName[],
	leasedTiers: readonly CurrentVideoTierName[],
	canChangeGroup: () => boolean = () => true,
): Promise<boolean> => {
	const groups = await Promise.all(CARBON_GROUPS.map(async ({ suffix, tiers }) => {
		const name = `${config.groupPrefix}-${suffix}`
		const claimable = tiers.some(tier => claimableTiers.includes(tier))
		const needed = claimable || tiers.some(tier => leasedTiers.includes(tier))
		const response = await clusterRequest(config, 'GET', name)
		if (response.status === 404) {
			await response.body?.cancel()
			if (claimable) {
				logging('WARN', `缺少 ${name} Carbon 容器组`, undefined, undefined, { recordingLogs: false })
			}
			return { name, claimable, needed, status: undefined }
		}
		if (!response.ok) {
			await response.body?.cancel()
			throw new Error(`查询 ${name} Carbon 容器组失败，HTTP ${response.status}`)
		}
		const group: unknown = await response.json()
		const status = typeof group === 'object' && group && 'current_state' in group && typeof group.current_state === 'object'
			&& group.current_state && 'status' in group.current_state && typeof group.current_state.status === 'string'
			? group.current_state.status
			: ''
		return { name, claimable, needed, status }
	}))

	let activeCount = groups.filter(({ status }) => status && ACTIVE_STATES.has(status)).length
	for (const { name, status, needed } of groups) {
		if (status && ACTIVE_STATES.has(status) && !needed && canChangeGroup()) {
			const stopped = await clusterRequest(config, 'POST', `${name}/stop`)
			await stopped.body?.cancel()
			if (!stopped.ok && stopped.status !== 409) {
				throw new Error(`停止 ${name} Carbon 容器组失败，HTTP ${stopped.status}`)
			}
			activeCount--
		}
	}
	for (const { name, status, claimable } of groups) {
		if (!status || !claimable || ACTIVE_STATES.has(status)) { continue }
		if (status === 'failed') {
			logging('ERROR', `${name} Carbon 容器组故障，仍有任务等待领取`, undefined, undefined, { recordingLogs: false })
		} else if (activeCount < config.maxWorkers && canChangeGroup()) {
			const started = await clusterRequest(config, 'POST', `${name}/start`)
			await started.body?.cancel()
			if (!started.ok && started.status !== 409) {
				throw new Error(`启动 ${name} Carbon 容器组失败，HTTP ${started.status}`)
			}
			activeCount++
		}
	}
	return activeCount > 0
}

/**
 * 定期在租约内修复任务与清单，配置集群时按队列启停 Carbon 压制服务。
 * @returns 关闭后台调度器的函数
 */
export const startCarbonScheduler = (): (() => void) => {
	const config = loadConfig()
	const ownerId = randomUUID()
	let stopped = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const poll = async (): Promise<void> => {
		let delay = POLL_MS
		try {
			const leaseUntil = await acquireSchedulerLease(ownerId)
			const stillOwnsLease = () => !stopped && Date.now() < leaseUntil
			if (!stillOwnsLease()) { return }
			await failExhaustedCarbonJobsService(stillOwnsLease)
			try {
				if (config && stillOwnsLease()) {
					// 先查队列再查租约，领取中的任务至少落在其中一次查询里。
					const claimableTiers = await listClaimableCarbonTiersService()
					const leasedTiers = await listLeasedCarbonTiersService()
					if (stillOwnsLease()) {
						await reconcileCarbonGroups(config, claimableTiers, leasedTiers, () => !stopped && Date.now() + CLUSTER_REQUEST_TIMEOUT_MS < leaseUntil)
					}
				}
			} finally {
				if (stillOwnsLease()) {
					await reconcileVideoManifestsService(stillOwnsLease)
				}
			}
		} catch (error) {
			delay = ERROR_RETRY_MS
			logging('ERROR', 'Carbon 压制服务调度失败', undefined, {
				reason: error instanceof Error ? error.message : 'MongoDB 任务查询失败',
			}, { recordingLogs: false })
		} finally {
			if (!stopped) {
				timer = setTimeout(() => void poll(), delay)
				timer.unref()
			}
		}
	}
	void poll()
	return () => {
		stopped = true
		clearTimeout(timer)
	}
}
