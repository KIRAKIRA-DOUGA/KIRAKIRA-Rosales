import { Schema } from 'mongoose'

/**
 * 分P 视频的数据
 */
const VideoPartSchema = {
	/** 分P 视频的顺序 - 非空 */
	id: { type: Number, required: true },
	/** 每 P 视频的标题 - 非空 */
	videoPartTitle: { type: String, required: true },
	/** 每 P 视频的链接 - 非空 */
	link: { type: String, required: true },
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

/**
 * 视频数据
 */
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
		/** 视频上传的日期，时间戳格式 - 非空 */
		uploadDate: { type: Number, required: true },
		/** 视频播放量 - 非空 */
		watchedCount: { type: Number, required: true },
		/** 创作者 UUID - 非空 */
		uploaderUUID: { type: String, required: true },
		/** 创作者 UID - 非空 */
		uploaderId: { type: Number, required: true },
		/** 视频时长，单位 ms - 非空 */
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
		/** 审核领取人 UID；无领取则不存在 */
		reviewClaimedByUid: { type: Number },
		/** 审核领取人 UUID */
		reviewClaimedByUUID: { type: String },
		/** 审核领取时间戳 */
		reviewClaimedAt: { type: Number },
		/** 是否在高亮审核池；缺省视为 false */
		reviewHighlighted: { type: Boolean, default: false },
		/** 高亮操作者 UID */
		reviewHighlightedByUid: { type: Number },
		/** 高亮时间戳 */
		reviewHighlightedAt: { type: Number },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'video'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		// 每类领取槽一人一条：仅当已领取（字段为 number）时唯一
		this.schemaInstance.index(
			{ reviewClaimedByUid: 1 },
			{ unique: true, partialFilterExpression: { reviewClaimedByUid: { $type: 'number' } } },
		)
		this.schemaInstance.index({ pendingReview: 1, reviewHighlighted: 1, reviewClaimedByUid: 1 })
	}
}
export const VideoSchema = new VideoSchemaFactory()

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
		/** 审核驳回理由；普通删除不写本字段 */
		_reviewRejectReason_: { type: String },
		/** 审核驳回时间戳 */
		_reviewRejectedAt_: { type: Number },
		/** 审核驳回操作者 UID */
		_reviewRejectedByUid_: { type: Number },
		/** 审核驳回操作者 UUID */
		_reviewRejectedByUUID_: { type: String },
	}
	/** MongoDB 集合名 */
	collectionName = 'removed-video'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)
}
export const RemovedVideoSchema = new RemovedVideoSchemaFactory()
