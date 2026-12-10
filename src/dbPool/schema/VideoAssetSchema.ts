import { InferSchemaType, Schema } from 'mongoose'
import { BASE_VIDEO_TIER, LEGACY_BASE_VIDEO_TIER } from '../../common/VideoTier.js'

/** R2 转码任务查询兼容未标记存储类型的旧任务。 */
export const r2VideoStorageFilter = { storageProvider: { $ne: 'cos' } } as const

// 早期 COS 视频只记录 bucket 和 objectKey，未写入 storageProvider 或 sourceKey。
const legacyCosVideoObjectKey = /^source\/video\/[a-f0-9]{32}$/
export const r2VideoAssetStorageFilter = {
	...r2VideoStorageFilter,
	$nor: [{ sourceKey: { $in: [null, ''] }, objectKey: legacyCosVideoObjectKey }],
}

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
	/** 历史素材的 480p 基础档 */
	[LEGACY_BASE_VIDEO_TIER]: VideoAssetTierSchema,
	/** 新素材的 540p 基础档（含音轨或低分辨率兜底） */
	[BASE_VIDEO_TIER]: VideoAssetTierSchema,
	/** 720p 高清档 */
	'720p': VideoAssetTierSchema,
	/** 1080p 全高清档 */
	'1080p': VideoAssetTierSchema,
}, { _id: false })

/**
 * R2 上传素材与转码任务状态 Schema
 */
const schema = {
	/** 素材唯一标识（32 位小写十六进制） - 非空 - 唯一 */
	assetId: { type: String, required: true, unique: true },
	/** 素材归属用户的私有 UUID - 非空 */
	ownerUUID: { type: String, required: true },
	/** 素材类型（视频或封面） - 非空 */
	kind: { type: String, enum: ['video', 'cover'], required: true },
	/** 图片成品的用途和目录。历史稿件封面省略此字段。 */
	imageUsage: { type: String, enum: ['cover', 'avatar', 'profile-banner', 'feed-group-cover'] as const },
	/** 已绑定的稿件 KVID，视频素材投稿后写入，防止同一素材重复生成稿件 */
	boundVideoId: Number,
	/** 素材整体处理状态 - 非空 */
	state: { type: String, enum: ['uploading', 'queued', 'processing', 'failed', 'ready'], required: true },
	/** 素材创建时间（Unix 毫秒时间戳） */
	createdAt: Number,
	/** 素材最近状态变更时间（Unix 毫秒时间戳） */
	updatedAt: Number,
	/** 不再使用的素材最早可回收时间 */
	reclaimAfter: Number,
	/** 一旦开始删除，素材禁止再被上传、绑定或签发 */
	reclaimStartedAt: Number,
	/** 回收操作租约截止时间，超时后可重试 */
	reclaimLeaseUntil: Number,
	/** 对象已经删除的时间，保留素材 ID 防止误用 */
	reclaimedAt: Number,
	/** 封面 COS 桶名。视频素材使用 sourceBucket。 */
	bucket: String,
	/** 封面 COS 对象键。视频素材使用 sourceKey。 */
	objectKey: String,
	/** R2 视频原片桶名 */
	sourceBucket: String,
	/** 视频对象存储。保留此字段用于识别已记录存储类型的旧 COS 视频。 */
	storageProvider: { type: String, enum: ['r2', 'cos'] as const },
	/** R2 视频原片对象键 */
	sourceKey: String,
	/** R2 上传代次 */
	uploadId: String,
	/** R2 分片上传会话 ID，仅分片上传使用 */
	multipartUploadId: String,
	/** 分片上传初始化时声明的原片字节数 */
	multipartSize: Number,
	/** 已确认的 R2 对象 ETag */
	sourceEtag: String,
	/** 封面上传确认使用的 COS 对象版本号 */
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
	/** 已发布的主清单对象键 */
	publishedManifestKey: String,
	/** 已发布的主清单版本 */
	publishedManifestRevision: { type: Number, default: 0 },
	/** 当前上传代次的 DASH 前缀 */
	manifestPrefix: String,
	/** 实测视频时长（毫秒） */
	durationMs: Number,
	/** 清单合成递增版本号，用于防止并发写入覆盖新档位 */
	manifestRevision: { type: Number, default: 0 },
	/** 已成功写入 R2 DASH 桶的主清单版本号 */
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

type VideoAssetStorage = Pick<InferSchemaType<typeof VideoAssetSchema.schemaInstance>, 'kind' | 'storageProvider' | 'sourceKey' | 'objectKey'>

/**
 * 判断视频素材是否来自已停用的 COS 路径，兼容早期未标记的记录。
 * @param asset 视频或图片素材的存储字段
 * @returns 是否应跳过此 COS 视频素材
 */
export const isRetiredCosVideoAsset = (asset: VideoAssetStorage): boolean => asset.kind === 'video'
	&& (asset.storageProvider === 'cos' || (!asset.sourceKey && legacyCosVideoObjectKey.test(asset.objectKey ?? '')))

VideoAssetSchema.schemaInstance.index({ ownerUUID: 1, kind: 1, state: 1, createdAt: -1 })
VideoAssetSchema.schemaInstance.index({ kind: 1, state: 1, updatedAt: -1 })
VideoAssetSchema.schemaInstance.index({ reclaimedAt: 1, reclaimAfter: 1, assetId: 1 })
