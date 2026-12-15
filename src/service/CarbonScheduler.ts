import { randomUUID } from 'node:crypto'
import { MongoServerError } from 'mongodb'
import { InferSchemaType } from 'mongoose'
import { type CurrentVideoTierName } from '../common/VideoTier.js'
import { findOneAndUpdateWithOperators4MongoDB } from '../dbPool/DbClusterPool.js'
import { SchedulerLeaseSchema } from '../dbPool/schema/SchedulerLeaseSchema.js'
import { failExhaustedCarbonJobsService, listClaimableCarbonTiersService, listLeasedCarbonTiersService, reconcileCarbonJobOutputsService } from './CarbonJobService.js'
import { reconcileVideoManifestsService } from './VideoAssetService.js'
import { logging } from './loggingService.js'

const POLL_MS = 15_000
const ERROR_RETRY_MS = 60_000
const SCHEDULER_LEASE_MS = 45_000
const CLUSTER_REQUEST_TIMEOUT_MS = 15_000
const ACTIVE_STATES = new Set(['pending', 'deploying', 'running'])
// 集群在 pending（准备镜像）期间拒绝 stop 并返回 400；此时尚无运行实例、不产生计算费用，待进入 deploying 后再停止。
const STOPPABLE_STATES = new Set(['deploying', 'running'])
type ClusterConfig = {
	apiKey: string;
	apiKeyHeader: string;
	groupsUrl: string;
	/** 同时处理全部档位的单个容器组名称 */
	groupName: string;
}

const loadConfig = (): ClusterConfig | undefined => {
	const apiKey = process.env.CARBON_CLUSTER_API_KEY?.trim()
	const apiKeyHeader = process.env.CARBON_CLUSTER_API_KEY_HEADER?.trim() || ''
	const apiUrl = process.env.CARBON_CLUSTER_API_URL?.trim()
	const project = process.env.CARBON_CLUSTER_PROJECT?.trim()
	const groupName = process.env.CARBON_CLUSTER_GROUP?.trim() || 'kirakira-carbon'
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
	if (!apiKey || !/^[A-Za-z0-9-]{1,64}$/.test(apiKeyHeader) || !url || url.protocol !== 'https:' || !project || !namePattern.test(project) || !namePattern.test(groupName)) {
		throw new Error('请完整配置 CARBON_CLUSTER_API_KEY、CARBON_CLUSTER_API_KEY_HEADER、CARBON_CLUSTER_API_URL 和 CARBON_CLUSTER_PROJECT')
	}
	return {
		apiKey,
		apiKeyHeader,
		groupsUrl: `${url.href.replace(/\/+$/, '')}/projects/${project}/containers`,
		groupName,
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
 * 启停预先创建的单个 GPU 容器组。该容器组领取全部档位，避免某一档分配不到节点时其余档位也无法压制。
 * @param config 集群 API 与容器组名称
 * @param claimableTiers 当前有可领取任务的档位
 * @param leasedTiers 当前仍有压制节点持有有效租约的档位
 * @param canChangeGroup 调度租约是否还足以完成一次集群 API 调用
 * @returns 容器组处于运行或部署中时返回 true
 */
export const reconcileCarbonGroup = async (
	config: ClusterConfig,
	claimableTiers: readonly CurrentVideoTierName[],
	leasedTiers: readonly CurrentVideoTierName[],
	canChangeGroup: () => boolean = () => true,
): Promise<boolean> => {
	const name = config.groupName
	const claimable = claimableTiers.length > 0
	const needed = claimable || leasedTiers.length > 0
	const response = await clusterRequest(config, 'GET', name)
	if (response.status === 404) {
		await response.body?.cancel()
		if (claimable) {
			logging('WARN', `缺少 ${name} Carbon 容器组`, undefined, undefined, { recordingLogs: false })
		}
		return false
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

	if (STOPPABLE_STATES.has(status) && !needed && canChangeGroup()) {
		// 队列与租约均已清空：停止容器组，回收实例，GPU 计费归零。
		const stopped = await clusterRequest(config, 'POST', `${name}/stop`)
		await stopped.body?.cancel()
		if (!stopped.ok && stopped.status !== 409) {
			throw new Error(`停止 ${name} Carbon 容器组失败，HTTP ${stopped.status}`)
		}
		return false
	}
	if (!claimable || ACTIVE_STATES.has(status)) {
		return ACTIVE_STATES.has(status)
	}
	if (status === 'failed') {
		logging('ERROR', `${name} Carbon 容器组故障，仍有任务等待领取`, undefined, undefined, { recordingLogs: false })
		return false
	}
	if (!canChangeGroup()) {
		return false
	}
	const started = await clusterRequest(config, 'POST', `${name}/start`)
	await started.body?.cancel()
	// 其他 Rosales 实例可能已启动同一容器组，冲突同样视为已启动。
	if (!started.ok && started.status !== 409) {
		throw new Error(`启动 ${name} Carbon 容器组失败，HTTP ${started.status}`)
	}
	return true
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
						await reconcileCarbonGroup(config, claimableTiers, leasedTiers, () => !stopped && Date.now() + CLUSTER_REQUEST_TIMEOUT_MS < leaseUntil)
					}
				}
			} finally {
				if (stillOwnsLease()) {
					await reconcileVideoManifestsService(stillOwnsLease)
				}
				if (stillOwnsLease()) {
					await reconcileCarbonJobOutputsService(stillOwnsLease)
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
