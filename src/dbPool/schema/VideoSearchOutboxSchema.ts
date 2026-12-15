import { Schema } from 'mongoose'

const schema = {
	/** 稿件 KVID，同一稿件的事件合并至最新版本 */
	videoId: { type: Number, required: true, unique: true },
	/** 需要同步的审核版本 */
	targetVersion: { type: Number, required: true },
	/** 尚未处理的最早事件时间 */
	queuedAt: { type: Number, required: true },
	/** 下次可处理的服务端时间，处理期间用作工作租约 */
	nextAttemptAt: { type: Number, required: true },
	/** 失败次数，用于重试退避 */
	attempts: { type: Number, required: true },
	/** 最近一次失败原因 */
	lastError: String,
	/** 已同步事件保留至后台清理 */
	completedAt: Date,
}

const schemaInstance = new Schema(schema)
schemaInstance.index({ completedAt: 1, nextAttemptAt: 1 })
schemaInstance.index({ completedAt: 1, queuedAt: 1 })
schemaInstance.index({ completedAt: 1 }, { expireAfterSeconds: 24 * 60 * 60, name: 'expireCompletedVideoSearchEvents' })

export const VideoSearchOutboxSchema = {
	schema,
	collectionName: 'video-search-outbox',
	schemaInstance,
}
