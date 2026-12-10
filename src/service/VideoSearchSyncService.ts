import { Client, errors } from '@elastic/elasticsearch'
import { isDeepStrictEqual } from 'node:util'
import { ClientSession, InferSchemaType } from 'mongoose'
import { countDataFromMongoDB, findOneAndUpdateWithOperators4MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { VideoSearchOutboxSchema } from '../dbPool/schema/VideoSearchOutboxSchema.js'
import { EsSchema2TsType } from '../elasticsearchPool/ElasticsearchClusterPoolTypes.js'
import { VideoDocument } from '../elasticsearchPool/template/VideoDocument.js'
import { isVideoPublic } from './ReviewStateService.js'
import { logging } from './loggingService.js'

const { schemaInstance: outboxSchema, collectionName: outboxCollection } = VideoSearchOutboxSchema
type OutboxEvent = InferSchemaType<typeof outboxSchema>
type Video = InferSchemaType<typeof VideoSchema.schemaInstance>
const { indexName } = VideoDocument
type SearchDocument = Partial<EsSchema2TsType<typeof VideoDocument.schema>> & { kvid: number; searchable: boolean; reviewVersion: number }

const POLL_MS = 5_000
const RECONCILE_MS = 30_000
const LEASE_MS = 60_000
const BATCH_SIZE = 50
const WARNING_AGE_MS = 5 * 60_000
const WARNING_COUNT = 500
const REQUEST_OPTIONS = { requestTimeout: 10_000, maxRetries: 0 }

const searchId = (videoId: number): string => `video:${videoId}`

/**
 * 在更新稿件的事务内记录搜索同步需求，同一稿件始终保留最新版本。
 * @param videoId 稿件 KVID
 * @param reviewVersion 审核版本
 * @param session 更新稿件的事务，搜索对账时省略
 * @returns 事件已保存，MongoDB 失败时抛出原始错误
 */
export const enqueueVideoSearchSync = async (videoId: number, reviewVersion: number, session?: ClientSession): Promise<void> => {
	const now = Date.now()
	const result = await findOneAndUpdateWithOperators4MongoDB<OutboxEvent>(
		{ videoId },
		[{
			$set: {
				videoId,
				targetVersion: { $max: [{ $ifNull: ['$targetVersion', 0] }, reviewVersion] },
				queuedAt: { $cond: [{ $ifNull: ['$completedAt', false] }, now, { $ifNull: ['$queuedAt', now] }] },
				// 对账保留已经排队的重试时间及工作租约，避免故障期间反复清空退避。
				nextAttemptAt: session ? now : { $cond: [{ $ifNull: ['$completedAt', false] }, now, { $ifNull: ['$nextAttemptAt', now] }] },
				attempts: session ? 0 : { $cond: [{ $ifNull: ['$completedAt', false] }, 0, { $ifNull: ['$attempts', 0] }] },
				completedAt: '$$REMOVE',
			},
		}],
		outboxSchema, outboxCollection, { session, preserveError: true, upsert: true },
	)
	if (!result.success) { throw new Error(result.message) }
}

const toDocument = (videoId: number, version: number, video?: Video): SearchDocument => {
	const common = { kvid: videoId, reviewVersion: version }
	if (!video || !isVideoPublic(video)) {
		// 只保留版本标记。ES 的删除版本仅短期保留，持久标记可阻止迟到的旧写入恢复不可见稿件。
		return { ...common, searchable: false }
	}
	return {
		...common,
		searchable: true,
		title: video.title,
		...(typeof video.description === 'string' ? { description: video.description } : {}),
		videoCategory: video.videoCategory,
		videoTagList: video.videoTagList.map(({ tagId, tagNameList, editDateTime }) => ({
			tagId, editDateTime,
			tagNameList: tagNameList.map(({ lang, tagName }) => ({
				lang,
				tagName: tagName.map(({ name, isDefault, isOriginalTagName }) => ({
					name, isDefault, ...(typeof isOriginalTagName === 'boolean' ? { isOriginalTagName } : {}),
				})),
			})),
		})),
	}
}

const readVideos = async (ids: number[]): Promise<Map<number, Video>> => {
	const result = await selectDataFromMongoDB<Video>(
		{ videoId: { $in: ids } }, {}, VideoSchema.schemaInstance, VideoSchema.collectionName,
		{ readPreference: 'primary', preserveError: true },
	)
	if (!result.success) { throw new Error(result.message) }
	return new Map(result.result?.map(video => [video.videoId, video]))
}

const writeSearchDocument = async (client: Client, document: SearchDocument): Promise<void> => {
	const id = searchId(document.kvid)
	try {
		await client.index({ index: indexName, id, version: document.reviewVersion, version_type: 'external_gte', document }, REQUEST_OPTIONS)
	} catch (error) {
		// 其他工作进程已经写入更新的审核版本。
		if (!(error instanceof errors.ResponseError) || error.statusCode !== 409) { throw error }
	}
	// 清理旧版自动生成的文档 ID 及历史十进制 KVID 文档 ID。
	const removed = await client.deleteByQuery({
		index: indexName,
		query: { bool: { filter: { term: { kvid: document.kvid } }, must_not: { ids: { values: [id] } } } },
	}, REQUEST_OPTIONS)
	if (removed.timed_out || removed.failures?.length) { throw new Error('搜索索引旧文档清理失败') }
}

const processOutbox = async (client: Client): Promise<void> => {
	const now = Date.now()
	const result = await selectDataFromMongoDB<OutboxEvent>(
		{ completedAt: { $exists: false }, nextAttemptAt: { $lte: now } }, {}, outboxSchema, outboxCollection,
		{ readPreference: 'primary', preserveError: true }, { nextAttemptAt: 1 }, { page: 1, pageSize: BATCH_SIZE },
	)
	if (!result.success || !result.result) { throw new Error(result.message) }
	for (const event of result.result) {
		if (Date.now() - now >= LEASE_MS / 2) { break }
		const nextAttemptAt = Date.now() + LEASE_MS
		const where = { videoId: event.videoId, targetVersion: event.targetVersion, completedAt: { $exists: false }, nextAttemptAt: event.nextAttemptAt }
		const leased = await findOneAndUpdateWithOperators4MongoDB<OutboxEvent>(
			where, { $set: { nextAttemptAt } }, outboxSchema, outboxCollection, { preserveError: true },
		)
		if (!leased.success) { continue }
		const lease = { ...where, nextAttemptAt }
		try {
			// 事件中无内容副本，每次重试均以主节点上的最新版本为准。
			const video = (await readVideos([event.videoId])).get(event.videoId)
			const version = Math.max(video?.reviewVersion ?? 1, event.targetVersion)
			await writeSearchDocument(client, toDocument(event.videoId, version, video))
			await findOneAndUpdateWithOperators4MongoDB<OutboxEvent>(
				lease, { $set: { completedAt: new Date() }, $unset: { lastError: 1 } }, outboxSchema, outboxCollection, { preserveError: true },
			)
		} catch (error) {
			const message = error instanceof Error ? error.message.slice(0, 500) : '搜索索引同步失败'
			const retryDelay = Math.min(5 * 60_000, POLL_MS * 2 ** Math.min(event.attempts, 6))
			await findOneAndUpdateWithOperators4MongoDB<OutboxEvent>(
				lease, { $inc: { attempts: 1 }, $set: { lastError: message, nextAttemptAt: Date.now() + retryDelay } },
				outboxSchema, outboxCollection, { preserveError: true },
			)
			logging('WARN', '稿件搜索索引同步失败，已安排重试', undefined, { videoId: event.videoId, attempt: event.attempts + 1 }, { recordingLogs: false })
		}
	}
}

const matchesCurrentDocument = (indexed: SearchDocument | undefined, expected: SearchDocument): boolean => {
	// 分 P 标题等不进入搜索文档，审核版本独自变化时无需重写相同文档。
	return Boolean(indexed && Number.isSafeInteger(indexed.reviewVersion)) && indexed?.searchable === expected.searchable
		&& indexed.title === expected.title && indexed.description === expected.description && indexed.videoCategory === expected.videoCategory
		&& isDeepStrictEqual(indexed.videoTagList, expected.videoTagList)
}

const reconcileMongoPage = async (client: Client, after: number): Promise<number> => {
	const videos = await selectDataFromMongoDB<Video>(
		{ videoId: { $gt: after } }, {}, VideoSchema.schemaInstance, VideoSchema.collectionName,
		{ readPreference: 'primary', preserveError: true }, { videoId: 1 }, { page: 1, pageSize: BATCH_SIZE },
	)
	if (!videos.success || !videos.result) { throw new Error(videos.message) }
	if (!videos.result.length) { return 0 }
	const documents = new Map<string, SearchDocument | undefined>()
	try {
		const indexed = await client.mget<SearchDocument>({ index: indexName, ids: videos.result.map(video => searchId(video.videoId)) }, REQUEST_OPTIONS)
		for (const doc of indexed.docs) { documents.set(doc._id, '_source' in doc ? doc._source : undefined) }
	} catch (error) {
		// 新环境尚未创建索引时，第一批事件将创建索引。
		if (!(error instanceof errors.ResponseError) || error.statusCode !== 404) { throw error }
	}
	for (const video of videos.result) {
		const version = video.reviewVersion ?? 1
		const document = documents.get(searchId(video.videoId))
		if (!matchesCurrentDocument(document, toDocument(video.videoId, version, video))) {
			await enqueueVideoSearchSync(video.videoId, version)
		}
	}
	return videos.result.at(-1)?.videoId ?? 0
}

const reconcileSearchPage = async (client: Client, after: number): Promise<number> => {
	const indexed = await client.search<SearchDocument>({
		index: indexName,
		query: { bool: {
			filter: { range: { kvid: { gt: after } } },
			should: { constant_score: { filter: { bool: { must_not: { exists: { field: 'searchable' } } } }, boost: 2 } },
		} },
		collapse: { field: 'kvid' },
		sort: [{ kvid: 'asc' }, { _score: { order: 'desc' } }], size: BATCH_SIZE, track_total_hits: false,
	}, REQUEST_OPTIONS)
	const hits = indexed.hits.hits.filter(hit => Number.isSafeInteger(hit._source?.kvid))
	const videos = await readVideos(hits.flatMap(hit => hit._source?.kvid ?? []))
	for (const hit of hits) {
		const document = hit._source
		if (!document) { continue }
		const video = videos.get(document.kvid)
		const version = video?.reviewVersion ?? document.reviewVersion ?? 1
		if (hit._id !== searchId(document.kvid) || !matchesCurrentDocument(document, toDocument(document.kvid, version, video))) {
			await enqueueVideoSearchSync(document.kvid, version)
		}
	}
	return hits.at(-1)?._source?.kvid ?? 0
}

const checkBacklog = async (): Promise<void> => {
	const pending = { completedAt: { $exists: false } }
	const count = await countDataFromMongoDB<OutboxEvent>(pending, outboxSchema, outboxCollection, { readPreference: 'primary' })
	const oldest = await selectDataFromMongoDB<OutboxEvent>(
		pending, { queuedAt: 1 }, outboxSchema, outboxCollection, { readPreference: 'primary' }, { queuedAt: 1 }, { page: 1, pageSize: 1 },
	)
	const queuedAt = oldest.result?.[0]?.queuedAt
	const oldestAgeMs = queuedAt ? Date.now() - queuedAt : 0
	if ((count.result ?? 0) >= WARNING_COUNT || oldestAgeMs >= WARNING_AGE_MS) {
		logging('WARN', '稿件搜索索引同步积压超过阈值', undefined, { pending: count.result, oldestAgeMs }, { recordingLogs: false })
	}
}

/**
 * 启动搜索 outbox 重试及双向对账，复用 Koa 请求中使用的 Elasticsearch 客户端。
 * @param client 应用级 Elasticsearch 客户端
 * @returns 停止后台处理的回调
 */
export const startVideoSearchSyncService = (client: Client): (() => void) => {
	let stopped = false
	let nextReconcileAt = 0
	let mongoCursor = 0
	let searchCursor = 0
	let timer: ReturnType<typeof setTimeout> | undefined
	const poll = async (): Promise<void> => {
		try {
			await processOutbox(client)
			if (!stopped && Date.now() >= nextReconcileAt) {
				nextReconcileAt = Date.now() + RECONCILE_MS
				await checkBacklog()
				mongoCursor = await reconcileMongoPage(client, mongoCursor)
				searchCursor = await reconcileSearchPage(client, searchCursor)
			}
		} catch (error) {
			logging('ERROR', '搜索索引后台同步或对账失败', undefined, { reason: error instanceof Error ? error.message : '同步查询失败' }, { recordingLogs: false })
		} finally {
			if (!stopped) {
				timer = setTimeout(() => void poll(), POLL_MS)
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
