import { Schema } from 'mongoose'

/**
 * 内容审核申诉单
 */
class ReviewAppealSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 申诉对象类型：video / comment / danmaku - 非空 */
		targetType: { type: String, required: true },
		/** 对象 ID：视频 videoId 字符串 / 评论 commentRoute / 弹幕 _id - 非空 */
		targetId: { type: String, required: true },
		/** 申诉人 UID（内容作者）- 非空 */
		applicantUid: { type: Number, required: true },
		/** 申诉人 UUID - 非空 */
		applicantUUID: { type: String, required: true },
		/** 申诉理由 - 非空 */
		appealReason: { type: String, required: true },
		/** 创建时拷贝的原驳回理由 - 非空 */
		rejectReasonSnapshot: { type: String, required: true },
		/** 原驳回管理员 UID（申诉领取回避用） */
		originalRejectedByUid: { type: Number },
		/** 状态：open / approved / rejected - 非空 */
		status: { type: String, required: true },
		/** 管理员领取人 UID；未领取则不存在 */
		reviewClaimedByUid: { type: Number },
		/** 管理员领取人 UUID */
		reviewClaimedByUUID: { type: String },
		/** 领取时间戳 */
		reviewClaimedAt: { type: Number },
		/** 申诉驳回时管理员理由；通过时可空 */
		adminDecisionReason: { type: String },
		/** 创建时间 - 非空 */
		createdAt: { type: Number, required: true },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'review-appeal'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		// 同一 target 同时最多一条 open 申诉
		this.schemaInstance.index(
			{ targetType: 1, targetId: 1 },
			{ unique: true, partialFilterExpression: { status: 'open' } },
		)
		// 申诉池一人一条领取
		this.schemaInstance.index(
			{ reviewClaimedByUid: 1 },
			{ unique: true, partialFilterExpression: { status: 'open', reviewClaimedByUid: { $type: 'number' } } },
		)
		this.schemaInstance.index({ status: 1, reviewClaimedByUid: 1, createdAt: -1 })
		this.schemaInstance.index({ applicantUid: 1, createdAt: -1 })
	}
}
export const ReviewAppealSchema = new ReviewAppealSchemaFactory()
