import { Schema } from 'mongoose'

/**
 * 单个视频分档转码状态
 */
const VideoAssetTierSchema = new Schema({
	/** 分档转码状态 - 非空 */
	state: { type: String, enum: ['queued', 'processing', 'ready', 'skipped', 'failed'], required: true },
	/** 开始处理的时间戳 */
	startedAt: Number,
	/** 最近状态更新时间戳 */
	updatedAt: Number,
}, { _id: false })

/**
 * 视频与封面上传素材各分辨率分档状态集合
 */
const VideoAssetTiersSchema = new Schema({
	/** 480p 基础档（含音轨或低分辨率兜底） */
	'480p': VideoAssetTierSchema,
	/** 720p 高清档 */
	'720p': VideoAssetTierSchema,
	/** 1080p 全高清档 */
	'1080p': VideoAssetTierSchema,
}, { _id: false })

/**
 * COS 上传素材与转码任务状态 Schema
 */
const schema = {
	/** 素材唯一标识（32 位小写十六进制） - 非空 - 唯一 */
	assetId: { type: String, required: true, unique: true },
	/** 素材归属用户的私有 UUID - 非空 */
	ownerUUID: { type: String, required: true },
	/** 素材类型（视频或封面） - 非空 */
	kind: { type: String, enum: ['video', 'cover'], required: true },
	/** 已绑定的稿件 KVID，视频素材投稿后写入，防止同一素材重复生成稿件 */
	boundVideoId: Number,
	/** 素材整体处理状态 - 非空 */
	state: { type: String, enum: ['uploading', 'queued', 'processing', 'failed', 'ready'], required: true },
	/** 存储桶名称 */
	bucket: String,
	/** COS 对象键 */
	objectKey: String,
	/** 已确认的 COS 对象版本 ID */
	sourceVersion: String,
	/** 已确认的源文件字节数 */
	sourceSize: Number,
	/** 本次转码执行标识 */
	attempt: String,
	/** 最近一次领取或开始处理的时间戳 */
	startedAt: Number,
	/** 投递转码任务的次数 */
	dispatchAttempts: Number,
	/** 主 DASH 清单对象键 */
	manifestKey: String,
	/** 实测视频时长（毫秒） */
	durationMs: Number,
	/** 清单合成递增版本号，用于防止并发写入覆盖新档位 */
	manifestRevision: { type: Number, default: 0 },
	/** 已成功写入 COS 主清单的递增版本号 */
	manifestSyncedRevision: { type: Number, default: 0 },
	/** 各分辨率容器的并行转码状态 */
	tiers: VideoAssetTiersSchema,
}

/**
 * 视频与封面素材表配置
 */
export const VideoAssetSchema = {
	/** MongoDB Schema 定义 */
	schema,
	/** MongoDB 集合名 */
	collectionName: 'video-assets',
	/** Mongoose Schema 实例 */
	schemaInstance: new Schema(schema),
}
