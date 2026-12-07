import { Schema } from 'mongoose'

/**
 * 审核操作日志
 */
class ReviewLogSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 审核对象类型 - 非空 */
		targetType: { type: String, required: true },
		/** 审核对象 ID（视频 videoId / 评论 commentRoute / 弹幕 _id / 申诉 appealId 等） - 非空 */
		targetId: { type: String, required: true },
		/**
		 * 动作 - 非空
		 * claim / claim_by_id / release / highlight / unhighlight / approve / reject / keyword_hit
		 * appeal_create / appeal_claim / appeal_claim_by_id / appeal_release / appeal_approve / appeal_reject
		 */
		action: { type: String, required: true },
		/** 操作者 UID；keyword_hit 记内容作者 UID */
		reviewerUid: { type: Number, required: true },
		/** 操作者 UUID */
		reviewerUUID: { type: String, required: true },
		/** 附加信息（命中词、驳回理由等） */
		extra: { type: Schema.Types.Mixed },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'review-log'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		this.schemaInstance.index({ targetType: 1, targetId: 1, editDateTime: -1 })
		this.schemaInstance.index({ editDateTime: -1 })
	}
}
export const ReviewLogSchema = new ReviewLogSchemaFactory()
