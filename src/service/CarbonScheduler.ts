import { CURRENT_VIDEO_TIERS, type CurrentVideoTierName } from '../common/VideoTier.js'
import { listClaimableCarbonTiersService, listLeasedCarbonTiersService } from './CarbonJobService.js'
import { logging } from './loggingService.js'

const POLL_MS = 15_000
const ERROR_RETRY_MS = 60_000
const IDLE_RECONCILE_MS = 300_000
const ACTIVE_STATES = new Set(['pending', 'deploying', 'running'])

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
	const maxWorkers = process.env.CARBON_CLUSTER_MAX_WORKERS?.trim() || '3'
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
	if (!apiKey || !/^[A-Za-z0-9-]{1,64}$/.test(apiKeyHeader) || !url || url.protocol !== 'https:' || !project || !namePattern.test(project) || !namePattern.test(`${groupPrefix}-1080p`)) {
		throw new Error('请完整配置 CARBON_CLUSTER_API_KEY、CARBON_CLUSTER_API_KEY_HEADER、CARBON_CLUSTER_API_URL 和 CARBON_CLUSTER_PROJECT')
	}
	if (!/^[1-3]$/.test(maxWorkers)) {
		throw new Error('CARBON_CLUSTER_MAX_WORKERS 必须为 1 到 3 的整数')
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
	signal: AbortSignal.timeout(15_000),
})

/**
 * 按档位启动或停止 GPU 集群中预先创建的 Carbon 容器组。每档一个单副本容器组，镜像与压制服务的环境变量
 * 在容器组中配置，Rosales 只调用 start / stop，集群 API 密钥从不下发给压制节点。
 * 进程退出不等于实例停止：压制进程跑完一个任务退出后集群会按重启策略重新拉起它，
 * 只有容器组被停止后实例才会被回收并停止计费，所以档位没有可领任务且没有有效租约时必须停止。
 * @param config 集群 API、容器组前缀和并发上限
 * @param claimableTiers 当前有可领取任务的档位
 * @param leasedTiers 当前仍有压制节点持有有效租约的档位
 * @returns 仍有容器组处于运行或部署中时返回 true
 */
export const reconcileCarbonGroups = async (
	config: ClusterConfig,
	claimableTiers: readonly CurrentVideoTierName[],
	leasedTiers: readonly CurrentVideoTierName[],
): Promise<boolean> => {
	const states = new Map<CurrentVideoTierName, string>()
	for (const tier of CURRENT_VIDEO_TIERS) {
		const response = await clusterRequest(config, 'GET', `${config.groupPrefix}-${tier}`)
		if (response.status === 404) {
			await response.body?.cancel()
			continue
		}
		if (!response.ok) {
			await response.body?.cancel()
			throw new Error(`查询 ${tier} Carbon 容器组失败，HTTP ${response.status}`)
		}
		const group: unknown = await response.json()
		const status = typeof group === 'object' && group && 'current_state' in group && typeof group.current_state === 'object'
			&& group.current_state && 'status' in group.current_state && typeof group.current_state.status === 'string'
			? group.current_state.status
			: ''
		states.set(tier, status)
	}

	let activeCount = [...states.values()].filter(status => ACTIVE_STATES.has(status)).length
	for (const tier of CURRENT_VIDEO_TIERS) {
		const status = states.get(tier)
		if (status === undefined) {
			if (claimableTiers.includes(tier)) {
				logging('WARN', `缺少 ${config.groupPrefix}-${tier} Carbon 容器组`, undefined, undefined, { recordingLogs: false })
			}
			continue
		}
		const active = ACTIVE_STATES.has(status)
		const needed = claimableTiers.includes(tier) || leasedTiers.includes(tier)
		if (!active && status !== 'failed' && claimableTiers.includes(tier) && activeCount < config.maxWorkers) {
			const started = await clusterRequest(config, 'POST', `${config.groupPrefix}-${tier}/start`)
			await started.body?.cancel()
			// 其他 Rosales 实例可能已启动同一容器组，冲突同样占用本轮容量。
			if (!started.ok && started.status !== 409) {
				throw new Error(`启动 ${tier} Carbon 容器组失败，HTTP ${started.status}`)
			}
			activeCount++
		} else if (!needed && active) {
			// 队列与租约均已清空：停止容器组，回收全部实例，GPU 计费归零。
			const stopped = await clusterRequest(config, 'POST', `${config.groupPrefix}-${tier}/stop`)
			await stopped.body?.cancel()
			if (!stopped.ok && stopped.status !== 409) {
				throw new Error(`停止 ${tier} Carbon 容器组失败，HTTP ${stopped.status}`)
			}
			activeCount--
		}
	}
	return activeCount > 0
}

/**
 * 定期检查 MongoDB 的可领任务与有效租约，按需启停 GPU 集群中的 Carbon 压制服务。未配置集群时不启动。
 * @returns 关闭后台调度器的函数
 */
export const startCarbonScheduler = (): (() => void) => {
	const config = loadConfig()
	if (!config) {
		return () => undefined
	}
	let stopped = false
	let timer: ReturnType<typeof setTimeout> | undefined
	let nextIdleReconcileAt = 0
	const poll = async (): Promise<void> => {
		let delay = POLL_MS
		try {
			const [claimableTiers, leasedTiers] = await Promise.all([listClaimableCarbonTiersService(), listLeasedCarbonTiersService()])
			const now = Date.now()
			if (!stopped && (claimableTiers.length > 0 || leasedTiers.length > 0 || now >= nextIdleReconcileAt)) {
				const groupActive = await reconcileCarbonGroups(config, claimableTiers, leasedTiers)
				nextIdleReconcileAt = now + (groupActive ? POLL_MS : IDLE_RECONCILE_MS)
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
