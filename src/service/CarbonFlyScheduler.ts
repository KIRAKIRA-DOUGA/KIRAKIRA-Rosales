import { hasClaimableCarbonJobService } from './CarbonJobService.js'
import { logging } from './loggingService.js'

const MACHINE_NAME = 'carbon-transcode'
const POLL_MS = 15_000
const ERROR_RETRY_MS = 60_000
const STOPPED_GRACE_MS = 60_000
const IDLE_RECONCILE_MS = 300_000

type FlyConfig = {
	app: string;
	authorization: string;
	image: string;
	region: string;
}

const loadConfig = (): FlyConfig | undefined => {
	const app = process.env.FLY_APP_NAME?.trim()
	const token = process.env.FLY_API_TOKEN?.trim()
	const image = process.env.FLY_IMAGE_REF?.trim()
	const region = process.env.FLY_REGION?.trim() || 'sin'
	if (!app && !token && !image) {
		return undefined
	}
	if (!app || !token || !image || !/^[a-z0-9-]+$/.test(app) || !/^[a-z]{3}$/.test(region)) {
		throw new Error('请完整配置 FLY_APP_NAME、FLY_API_TOKEN 和 FLY_IMAGE_REF')
	}
	const authorization = token.includes(' ') ? token : `Bearer ${token}`
	return { app, authorization, image, region }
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
 * 检查临时 Carbon Machine，清理已停止的实例，有任务时创建新实例。
 * @param config Carbon App 的镜像、地域和 Fly 凭证
 * @param createIfMissing 队列存在可领取任务时允许创建实例
 * @returns 仍有实例存在或已经提交创建请求时返回 true
 */
export const reconcileCarbonMachine = async (config: FlyConfig, createIfMissing = true): Promise<boolean> => {
	const list = await flyRequest(config, 'GET')
	if (!list.ok) {
		throw new Error(`查询 Carbon Machine 失败，Fly HTTP ${list.status}`)
	}
	const machines: unknown = await list.json()
	if (!Array.isArray(machines)) {
		throw new Error('Fly Machine 列表格式无效')
	}
	const current = machines.find((machine: unknown): machine is Record<string, unknown> =>
		typeof machine === 'object' && machine !== null && 'name' in machine && machine.name === MACHINE_NAME
		&& (!('state' in machine) || machine.state !== 'destroyed'),
	)
	if (current) {
		// 给 Fly 的自动销毁留出时间。只有确认已停止的本调度器实例才走删除兜底。
		if (current.state === 'stopped' && typeof current.id === 'string'
			&& typeof current.updated_at === 'string' && Date.parse(current.updated_at) + STOPPED_GRACE_MS < Date.now()) {
			const deletion = await flyRequest(config, 'DELETE', current.id)
			if (!deletion.ok && deletion.status !== 404 && deletion.status !== 409) {
				throw new Error(`清理已停止 Carbon Machine 失败，Fly HTTP ${deletion.status}`)
			}
			await deletion.body?.cancel()
			return deletion.status === 409
		}
		return true
	}
	if (!createIfMissing) {
		return false
	}
	const created = await flyRequest(config, 'POST', undefined, {
		name: MACHINE_NAME,
		region: config.region,
		skip_service_registration: true,
		config: {
			image: config.image,
			auto_destroy: true,
			restart: { policy: 'no' },
			guest: { cpu_kind: 'shared', cpus: 4, memory_mb: 4096 },
			rootfs: { size_gb: 25, persist: 'never' },
			stop_config: { signal: 'SIGTERM', timeout: '30s' },
			services: [],
		},
	})
	await created.body?.cancel()
	// 创建响应可能丢失，或其他 Rosales 实例先创建成功。下一轮总是先查询 Fly。
	if (!created.ok && created.status !== 409) {
		throw new Error(`创建 Carbon Machine 失败，Fly HTTP ${created.status}`)
	}
	return true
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
			const hasClaimable = await hasClaimableCarbonJobService()
			const now = Date.now()
			if (!stopped && (hasClaimable || now >= nextIdleReconcileAt)) {
				const machineExists = await reconcileCarbonMachine(config, hasClaimable)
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
