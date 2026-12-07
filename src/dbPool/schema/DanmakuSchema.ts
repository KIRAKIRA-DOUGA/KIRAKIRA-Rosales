import { Schema } from 'mongoose'

/**
 * 弾幕数据
 */
class DanmakuSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** KVID 视频 ID - 非空 */
		videoId: { type: Number, required: true },
		/** 弹幕发送者的的 UUID，关联用户安全集合的 UUID - 非空 */
		UUID: { type: String, required: true },
		/** 弹幕发送者的 UID - 非空 */
		uid: { type: Number, required: true },
		/** 弹幕发送的时机，单位：秒（支持小数） - 非空  */
		time: { type: Number, required: true },
		/** 弾幕文本 - 非空 */
		text: { type: String, required: true },
		/** 弾幕颜色 - 非空 */
		color: { type: String, required: true },
		/** 弹幕字体大小 - 非空 */ /** 后端只存储三种数据，在前端再根据类型映射为 css 可用的像素 */ /** 默认 'medium' —— 中等尺寸 */
		fontSize: { type: String, enum: ['small', 'medium', 'large'], required: true, default: 'medium' },
		/** 弹幕发射模式 - 非空 */ /** 默认 'rtl' —— 从右舷向左发射 */
		mode: { type: String, enum: ['ltr', 'rtl', 'top', 'bottom'], required: true, default: 'rtl' },
		/** 是否启用彩虹弹幕 - 非空 */ /** 默认 false —— 不启用 */
		enableRainbow: { type: Boolean, required: false, default: false },
		/** 是否待审核；缺省/false 视为已公开 */
		pendingReview: { type: Boolean, default: false },
		/** 审核领取人 UID */
		reviewClaimedByUid: { type: Number },
		/** 审核领取人 UUID */
		reviewClaimedByUUID: { type: String },
		/** 审核领取时间戳 */
		reviewClaimedAt: { type: Number },
		/** 是否在高亮审核池 */
		reviewHighlighted: { type: Boolean, default: false },
		/** 高亮操作者 UID */
		reviewHighlightedByUid: { type: Number },
		/** 高亮时间戳 */
		reviewHighlightedAt: { type: Number },
		/** 命中的审核关键词快照 */
		reviewMatchedKeywords: { type: [String] },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'danmaku'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		this.schemaInstance.index(
			{ reviewClaimedByUid: 1 },
			{ unique: true, partialFilterExpression: { reviewClaimedByUid: { $type: 'number' } } },
		)
		this.schemaInstance.index({ pendingReview: 1, reviewHighlighted: 1, reviewClaimedByUid: 1 })
		this.schemaInstance.index({ uid: 1, editDateTime: -1 })
	}
}

export const DanmakuSchema = new DanmakuSchemaFactory()

/**
 * 已删除的弹幕数据
 */
class RemovedDanmakuSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 原来的弹幕数据集合 */
		...DanmakuSchema.schema,
		/** 操作者 UUID - 非空 */
		_operatorUUID_: { type: String, required: true },
		/** 操作者 UID - 非空 */
		_operatorUid_: { type: Number, required: true },
		/** 审核驳回理由；普通删除不写 */
		_reviewRejectReason_: { type: String },
		/** 审核驳回时间戳 */
		_reviewRejectedAt_: { type: Number },
		/** 审核驳回操作者 UID */
		_reviewRejectedByUid_: { type: Number },
		/** 审核驳回操作者 UUID */
		_reviewRejectedByUUID_: { type: String },
	}
	/** MongoDB 集合名 */
	collectionName = 'removed-danmaku'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		this.schemaInstance.index({ uid: 1, _reviewRejectedAt_: -1 })
	}
}
export const RemovedDanmakuSchema = new RemovedDanmakuSchemaFactory()
