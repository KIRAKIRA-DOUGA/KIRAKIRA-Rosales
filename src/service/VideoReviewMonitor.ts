import { countDataFromMongoDB, selectDataByAggregateFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { VideoReviewLogSchema } from '../dbPool/schema/VideoReviewSchema.js'
import { expireReviewClaims, getReviewPoolStatus } from './VideoReviewService.js'
import { hasReviewTargets, reviewRead, reviewTasksFilter } from './VideoReviewStore.js'
import { logging } from './loggingService.js'

const minute = 60_000
const day = 24 * 60 * minute
const limits = { backlog: 500, oldestAgeMs: day, failed: 1, waiting: 100, leaseExpiryRate: 0.15, releaseRate: 0.5, highlightAverageMs: 24 * 60 * minute, stateConflicts: 1 }

const report = async (): Promise<void> => {
	const now = Date.now()
	const backlogFilter = { $and: [reviewTasksFilter, { isLocked: { $ne: true } }] }
	const conflictFilter = {
		deletedAt: null,
		$or: [
			{ reviewStatus: 'approved', pendingReview: true },
			{ reviewStatus: { $in: ['pending', 'rejected'] }, pendingReview: false },
			{ videoPart: { $elemMatch: { reviewStatus: 'approved', pendingReview: true } } },
			{ videoPart: { $elemMatch: { reviewStatus: { $in: ['pending', 'rejected'] }, pendingReview: false } } },
		],
	}
	const [backlog, oldest, conflicts, pool, logs] = await Promise.all([
		countDataFromMongoDB(backlogFilter, VideoSchema.schemaInstance, VideoSchema.collectionName, { readPreference: 'primary' }),
		reviewRead(VideoSchema, backlogFilter, undefined, { editDateTime: 1 }, { page: 1, pageSize: 20 }),
		countDataFromMongoDB(conflictFilter, VideoSchema.schemaInstance, VideoSchema.collectionName, { readPreference: 'primary' }),
		getReviewPoolStatus({ uuid: 'monitor:video-review' }),
		selectDataByAggregateFromMongoDB(VideoReviewLogSchema.schemaInstance, VideoReviewLogSchema.collectionName, [
			{ $match: { createdAt: { $gte: now - day }, $or: [
				{ action: { $in: ['claim', 'release', 'claimExpired'] } }, { highlightDurationMs: { $exists: true } },
			] } },
			{ $group: {
				_id: '$operatorUUID',
				operatorUid: { $max: '$operatorUid' },
				claims: { $sum: { $cond: [{ $eq: ['$action', 'claim'] }, 1, 0] } },
				releases: { $sum: { $cond: [{ $eq: ['$action', 'release'] }, 1, 0] } },
				expired: { $sum: { $cond: [{ $eq: ['$action', 'claimExpired'] }, 1, 0] } },
				highlightTotal: { $sum: { $ifNull: ['$highlightDurationMs', 0] } },
				highlightCount: { $sum: { $cond: [{ $isNumber: '$highlightDurationMs' }, 1, 0] } },
			} },
		], { readPreference: 'primary' }),
	])
	const counts = (logs.result ?? []).map(row => row as typeof row & {
		operatorUid?: number; claims: number; releases: number; expired: number; highlightTotal: number; highlightCount: number;
	})
	const sum = (field: 'claims' | 'expired' | 'highlightTotal' | 'highlightCount') => counts.reduce((total, row) => total + row[field], 0)
	const first = oldest.find(hasReviewTargets)
	const metrics = {
		backlog: backlog.result ?? 0,
		oldestAgeMs: first ? now - first.editDateTime : 0,
		failed: pool.failed, waiting: pool.waiting,
		leaseExpiryRate: sum('expired') / Math.max(1, sum('claims')),
		stateConflicts: conflicts.result ?? 0,
		highlightAverageMs: sum('highlightTotal') / Math.max(1, sum('highlightCount')),
	}
	const excessiveReleases = counts.filter(row => row.claims >= 10 && row.releases / row.claims >= limits.releaseRate)
		.map(row => ({ uid: row.operatorUid, releaseRate: row.releases / row.claims }))
	const alarm = excessiveReleases.length || (Object.keys(metrics) as (keyof typeof metrics)[]).some(key => metrics[key] >= limits[key])
	logging(alarm ? 'WARN' : 'INFO', '稿件审核运营指标', undefined, { ...metrics, excessiveReleases }, { recordingLogs: false })
}

/** 启动过期租约清理与审核运营指标采集。 @returns 停止采集函数 */
export const startVideoReviewMonitor = (): (() => void) => {
	let running = false
	let lastReport = 0
	const timer = setInterval(() => {
		if (running) { return }
		running = true
		void (async () => {
			await expireReviewClaims()
			if (Date.now() - lastReport >= 10 * minute) {
				await report()
				lastReport = Date.now()
			}
		})().catch(error => {
			logging('ERROR', '稿件审核监控任务失败', error, undefined, { recordingLogs: false })
		}).finally(() => { running = false })
	}, minute)
	timer.unref()
	return () => clearInterval(timer)
}

