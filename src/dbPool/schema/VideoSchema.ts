import { InferSchemaType, Schema } from 'mongoose'
import { rejectionFields, reviewReasonSchema, reviewStatuses, revisionStatuses } from './VideoReviewSchema.js'

/**
 * 分P 视频的数据
 */
const VideoPartSchema = {
	/** 分 P 的稳定标识，重排时保留 */
	_id: Schema.Types.ObjectId,
	/** 分P 视频的顺序 - 非空 */
	id: { type: Number, required: true },
	/** 每 P 视频的标题 - 非空 */
	videoPartTitle: { type: String, required: true },
	/** 已发布分 P 尚未审核的标题 */
	pendingTitle: String,
	/** 每 P 视频的链接，历史分 P 使用 */
	link: String,
	/** R2 素材标识，新投稿分 P 使用 */
	assetId: String,
	/** 分 P 是否待审核，历史记录缺省时视为已过审 */
	pendingReview: Boolean,
	reviewStatus: { type: String, enum: reviewStatuses },
	...rejectionFields,
	pendingAssetId: String,
	pendingAssetStatus: { type: String, enum: revisionStatuses },
	pendingAssetReason: reviewReasonSchema,
	/** 系统专用字段-最后编辑时间 - 非空 */
	editDateTime: { type: Number, required: true },
}

const VideoTagNameSchema = {
	/** TAG 名称 - 非空 */
	name: { type: String, required: true },
	/** 是否为该语言默认名 - 非空 */
	isDefault: { type: Boolean, required: true },
	/** 是否为 TAG 原名 - 非空 */
	isOriginalTagName: { type: Boolean, required: false },
}

/**
 * 不同语言所对应的 TAG 名
 */
const MultilingualVideoTagNameSchema = {
	/** TAG 的语言 - 非空，原则上应该唯一 // WARN: 无法指定指定子文档的唯一索引，只能在业务上避免并做校验 */
	lang: { type: String, required: true },
	/** 不同语言所对应的 TAG 名 */
	tagName: { type: [VideoTagNameSchema], required: true },
}

/**
 * 视频 TAG 数据
 */
const VideoTagSchema = {
	/** TAG ID - 非空，唯一 */
	tagId: { type: Number, required: true },
	/** 不同语言所对应的 TAG 名 */
	tagNameList: { type: [MultilingualVideoTagNameSchema], required: true },
	/** 系统专用字段-最后编辑时间 - 非空 */
	editDateTime: { type: Number, required: true },
}

/** 审核通过前与线上稿件隔离的完整元数据修订 */
const VideoRevisionSchema = new Schema({
	title: { type: String, required: true },
	image: { type: String, required: true },
	coverAssetId: String,
	description: String,
	videoCategory: { type: String, required: true },
	copyright: { type: String, required: true },
	originalAuthor: String,
	originalLink: String,
	pushToFeed: { type: Boolean, required: true },
	ensureOriginal: { type: Boolean, required: true },
	videoTagList: { type: [VideoTagSchema], required: true },
	status: { type: String, enum: revisionStatuses, required: true },
	reason: reviewReasonSchema,
	submittedAt: { type: Number, required: true },
}, { _id: false })

/** 视频数据 */
class VideoSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** KVID 视频 ID - 非空 - 唯一 */
		videoId: { type: Number, unique: true, required: true },
		/** 视频标题 - 非空 */
		title: { type: String, required: true },
		/** 分 P 视频的数据 - 非空 */
		videoPart: { type: [VideoPartSchema], required: true },
		/** 封面图链接 - 非空 */
		image: { type: String, required: true },
		/** 新投稿上传的封面素材，默认封面与历史稿件省略 */
		coverAssetId: String,
		/** 视频上传的日期，时间戳格式 - 非空 */
		uploadDate: { type: Number, required: true },
		/** 视频播放量 - 非空 */
		watchedCount: { type: Number, required: true },
		/** 创作者 UUID - 非空 */
		uploaderUUID: { type: String, required: true },
		/** 创作者 UID - 非空 */
		uploaderId: { type: Number, required: true },
		/** 视频所有分 P 的总时长，单位毫秒（ms） - 非空 */
		duration: { type: Number, required: true },
		/** 视频描述 */
		description: String,
		/** 视频分区 - 非空 */
		videoCategory: { type: String, required: true },
		/** 视频版权 - 非空 */
		copyright: { type: String, required: true },
		/** 原作者 */
		originalAuthor: { type: String, required: false },
		/** 原视频链接 */
		originalLink: { type: String, required: false },
		/** 是否发布到动态 - 非空 */
		pushToFeed: { type: Boolean, required: true },
		/** 声明为原创 - 非空 */
		ensureOriginal: { type: Boolean, required: true },
		/** 视频 TAG - 非空 */
		videoTagList: { type: [VideoTagSchema], required: true },
		/** 是否待审核 - 非空 */
		pendingReview: { type: Boolean, required: true },
		reviewStatus: { type: String, enum: reviewStatuses },
		...rejectionFields,
		pendingRevision: VideoRevisionSchema,
		reviewVersion: Number,
		publishedAt: Number,
		isLocked: Boolean,
		lockReason: String,
		lockedAt: Number,
		lockedByUUID: String,
		deletedAt: Number,
		isHighlighted: Boolean,
		highlightSessionId: String,
		highlightNote: String,
		highlightedAt: Number,
		highlightedByUUID: String,
		highlightedByUid: Number,
		highlightCommentCount: Number,
		reviewSkippedBy: { type: [String], default: undefined },
		claimedUntil: Number,
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'video'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)
}
export const VideoSchema = new VideoSchemaFactory()
export type ReviewVideo = InferSchemaType<typeof VideoSchema.schemaInstance>
export type ReviewVideoPart = ReviewVideo['videoPart'][number]
export type ReviewVideoRevision = NonNullable<ReviewVideo['pendingRevision']>

VideoSchema.schemaInstance.index({ reviewStatus: 1, isLocked: 1, isHighlighted: 1, claimedUntil: 1, uploaderUUID: 1 })
VideoSchema.schemaInstance.index({ 'videoPart.reviewStatus': 1, isLocked: 1, isHighlighted: 1, claimedUntil: 1 })
VideoSchema.schemaInstance.index({ 'videoPart.pendingAssetStatus': 1, isLocked: 1, isHighlighted: 1, claimedUntil: 1 })
VideoSchema.schemaInstance.index({ 'videoPart.pendingTitle': 1, isLocked: 1, isHighlighted: 1, claimedUntil: 1 })
VideoSchema.schemaInstance.index({ 'pendingRevision.status': 1, isLocked: 1, isHighlighted: 1, claimedUntil: 1 })
VideoSchema.schemaInstance.index({ isHighlighted: 1, highlightedAt: -1 })
VideoSchema.schemaInstance.index({ uploaderId: 1, editDateTime: -1 })
VideoSchema.schemaInstance.index({ videoCategory: 1, editDateTime: -1 })
VideoSchema.schemaInstance.index({ 'videoPart.assetId': 1, deletedAt: 1 })
VideoSchema.schemaInstance.index({ 'videoPart.pendingAssetId': 1, deletedAt: 1 })
VideoSchema.schemaInstance.index({ coverAssetId: 1, deletedAt: 1 })
VideoSchema.schemaInstance.index({ 'pendingRevision.coverAssetId': 1, deletedAt: 1 })
VideoSchema.schemaInstance.index({ 'videoPart.assetId': 1 })
VideoSchema.schemaInstance.index({ 'videoPart.pendingAssetId': 1 })
VideoSchema.schemaInstance.index({ coverAssetId: 1 })
VideoSchema.schemaInstance.index({ 'pendingRevision.coverAssetId': 1 })
VideoSchema.schemaInstance.index({ image: 1 })
VideoSchema.schemaInstance.index({ 'pendingRevision.image': 1 })

/**
 * 已删除的视频数据表
 */
class RemovedVideoSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 原来的视频数据集合 */
		...VideoSchema.schema,
		/** 操作者 UUID - 非空 */
		_operatorUUID_: { type: String, required: true },
		/** 操作者 UID - 非空 */
		_operatorUid_: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'removed-video'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)
}
export const RemovedVideoSchema = new RemovedVideoSchemaFactory()
