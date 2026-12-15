import { Schema } from 'mongoose'
import { VIDEO_TIERS } from '../../common/VideoTier.js'

/** 素材退役导致失败，保留期内重新绑定可重新排队。 */
export const VIDEO_JOB_CANCELLED = 'cancelled'

/**
 * Carbon 或 Rosales 内部 worker 的单档任务与租约。
 */
const schema = {
	/** Rosales 生成的任务唯一标识 */
	jobId: { type: String, required: true, unique: true },
	/** 素材唯一标识 */
	assetId: { type: String, required: true },
	/** R2 原片上传代次 */
	uploadId: { type: String, required: true },
	/** 视频分辨率档位 */
	tier: { type: String, enum: [...VIDEO_TIERS], required: true },
	/** R2 原片对象键 */
	sourceKey: { type: String, required: true },
	/** 保留旧对象存储标记，用于排除既有 COS 视频任务。 */
	storageProvider: { type: String, enum: ['r2', 'cos'] as const },
	/** 原片字节数 */
	sourceSize: { type: Number, required: true },
	/** 原片 ETag */
	sourceEtag: { type: String, required: true },
	/** 本次租约独占的 DASH 前缀 */
	outputPrefix: { type: String },
	/** 当前任务状态 */
	state: { type: String, enum: ['queued', 'processing', 'ready', 'skipped', 'failed'], required: true },
	/** 当前租约 ID */
	leaseId: { type: String },
	/** 租约过期时间（Unix epoch 毫秒） */
	leaseUntil: { type: Number },
	/** 当前租约开始时间 */
	startedAt: { type: Number },
	/** 任务已领取次数，用于限制失败后的重试 */
	attempts: { type: Number },
	/** 允许重新领取的时间 */
	retryAt: { type: Number },
	/** 实际视频时长（毫秒） */
	durationMs: { type: Number },
	/** 已确认的分档 MPD 对象键 */
	manifestKey: { type: String },
	/** MPD 引用的所有实际对象键 */
	objectKeys: { type: [String] },
	/** 失败或跳过原因。退役取消使用 code=cancelled，任务保持 failed 状态。 */
	error: { type: Schema.Types.Mixed },
	/** 最近一次被接受的结果摘要，用于幂等重放 */
	resultDigest: { type: String },
	/** 清理旧租约产物的计划时间（Unix epoch 毫秒），失败后再次尝试。 */
	outputCleanupAfter: Number,
	/** 创建时间 */
	createdAt: { type: Number, required: true },
	/** 更新时间 */
	updatedAt: { type: Number, required: true },
}

const schemaInstance = new Schema(schema)
schemaInstance.index({ assetId: 1, uploadId: 1, tier: 1, createdAt: 1 })
schemaInstance.index({ sourceKey: 1, createdAt: 1 })
schemaInstance.index({ state: 1, retryAt: 1, createdAt: 1 })
schemaInstance.index({ state: 1, leaseUntil: 1 })
schemaInstance.index({ outputCleanupAfter: 1 }, { sparse: true })

export const VideoAssetJobSchema = {
	/** MongoDB Schema 定义 */
	schema,
	/** MongoDB 集合名 */
	collectionName: 'video-asset-jobs',
	/** Mongoose Schema 实例 */
	schemaInstance,
}
