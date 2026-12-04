import { CURRENT_VIDEO_TIERS, type CurrentVideoTierName } from '../common/VideoTier.js'
import { listClaimableCarbonTiersService } from './CarbonJobService.js'
import { logging } from './loggingService.js'

const MACHINE_NAME = 'carbon-transcode'
const MANAGED_NAMES = new Set([MACHINE_NAME, ...CURRENT_VIDEO_TIERS.map(tier => `${MACHINE_NAME}-${tier}`)])
const POLL_MS = 15_000
const ERROR_RETRY_MS = 60_000
const STOPPED_GRACE_MS = 60_000
const IDLE_RECONCILE_MS = 300_000

type FlyConfig = {
	app: string;
	authorization: string;
	image: string;
	region: string;
	maxMachines: number;
}

const loadConfig = (): FlyConfig | undefined => {
	const app = process.env.FLY_APP_NAME?.trim()
	const token = process.env.FLY_API_TOKEN?.trim()
	const image = process.env.FLY_IMAGE_REF?.trim()
	const region = process.env.FLY_REGION?.trim() || 'sin'
	const maxMachines = process.env.FLY_MAX_MACHINES?.trim() || '3'
	if (!app && !token && !image) {
		return undefined
	}
	if (!app || !token || !image || !/^[a-z0-9-]+$/.test(app) || !/^[a-z]{3}$/.test(region)) {
		throw new Error('请完整配置 FLY_APP_NAME、FLY_API_TOKEN 和 FLY_IMAGE_REF')
	}
	const authorization = token.includes(' ') ? token : `Bearer ${token}`
	if (!/^[1-3]$/.test(maxMachines)) {
		throw new Error('FLY_MAX_MACHINES 必须为 1 到 3 的整数')
	}
	return { app, authorization, image, region, maxMachines: Number(maxMachines) }
}

const flyRequest = async (config: FlyConfig, method: string, machineId?: string, body?: object): Promise<Response> => {
	const baseUrl = `https://api.machines.dev/v1/apps/${config.app}/machines`
	return fetch(machineId ? `${baseUrl}/${encodeURIComponent(machineId)}` : baseUrl, {
		method,
		headers: { Authorization: config.authorization, 'Content-Type': 'application/json' },
		body: body && JSON.stringify(body),
		redirect: 'error',
		signal: AbortSignal.timeout(15_000),
	})
}

/**
 * 检查临时 Carbon Machine，并为缺少实例的可领档位补足容量。
 * @param config Carbon App 的镜像、地域、Fly 凭证和并发上限
 * @param claimableTiers 当前有可领取任务的档位
 * @returns 仍有实例存在或已经提交创建请求时返回 true
 */
export const reconcileCarbonMachine = async (config: FlyConfig, claimableTiers: readonly CurrentVideoTierName[]): Promise<boolean> => {
	const list = await flyRequest(config, 'GET')
	if (!list.ok) {
		throw new Error(`查询 Carbon Machine 失败，Fly HTTP ${list.status}`)
	}
	const machines: unknown = await list.json()
	if (!Array.isArray(machines)) {
		throw new Error('Fly Machine 列表格式无效')
	}
	const occupiedNames = new Set<string>()
	let activeCount = 0
	for (const machine of machines as unknown[]) {
		if (typeof machine !== 'object' || !machine || !('name' in machine) || typeof machine.name !== 'string'
			|| !MANAGED_NAMES.has(machine.name) || ('state' in machine && machine.state === 'destroyed')) {
			continue
		}
		// 给 Fly 的自动销毁留出时间。只有确认已停止的本调度器实例才走删除兜底。
		if ('state' in machine && machine.state === 'stopped' && 'id' in machine && typeof machine.id === 'string'
			&& 'updated_at' in machine && typeof machine.updated_at === 'string'
			&& Date.parse(machine.updated_at) + STOPPED_GRACE_MS < Date.now()) {
			const deletion = await flyRequest(config, 'DELETE', machine.id)
			if (!deletion.ok && deletion.status !== 404 && deletion.status !== 409) {
				throw new Error(`清理已停止 Carbon Machine 失败，Fly HTTP ${deletion.status}`)
			}
			await deletion.body?.cancel()
			if (deletion.status !== 409) {
				continue
			}
		}
		occupiedNames.add(machine.name)
		activeCount++
	}

	for (const tier of CURRENT_VIDEO_TIERS) {
		if (activeCount >= config.maxMachines) {
			break
		}
		const name = `${MACHINE_NAME}-${tier}`
		if (!claimableTiers.includes(tier) || occupiedNames.has(name)) {
			continue
		}
		const created = await flyRequest(config, 'POST', undefined, {
			name,
			region: config.region,
			skip_service_registration: true,
			config: {
				image: config.image,
				env: { CARBON_TIER: tier, CARBON_MAX_JOBS: '1' },
				auto_destroy: true,
				restart: { policy: 'no' },
				guest: { cpu_kind: 'shared', cpus: 4, memory_mb: 4096 },
				rootfs: { size_gb: 25, persist: 'never' },
				stop_config: { signal: 'SIGTERM', timeout: '30s' },
				services: [],
			},
		})
		await created.body?.cancel()
		// 其他 Rosales 实例可能先创建同档机器。冲突也占用本轮容量。
		if (!created.ok && created.status !== 409) {
			throw new Error(`创建 ${tier} Carbon Machine 失败，Fly HTTP ${created.status}`)
		}
		activeCount++
	}
	return activeCount > 0
}

/**
 * 定期检查 MongoDB 的可领任务并按需安排 Carbon。
 * @returns 关闭后台调度器的函数
 */
export const startCarbonFlyScheduler = (): (() => void) => {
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
			const claimableTiers = await listClaimableCarbonTiersService()
			const now = Date.now()
			if (!stopped && (claimableTiers.length > 0 || now >= nextIdleReconcileAt)) {
				const machineExists = await reconcileCarbonMachine(config, claimableTiers)
				nextIdleReconcileAt = now + (machineExists ? POLL_MS : IDLE_RECONCILE_MS)
			}
		} catch (error) {
			delay = ERROR_RETRY_MS
			logging('ERROR', 'Carbon Fly 调度失败', undefined, {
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
