import { Schema } from 'mongoose'

/**
 * 审核高亮意见（可增删改）
 */
class ReviewHighlightCommentSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 审核对象类型：video / comment / danmaku - 非空 */
		targetType: { type: String, required: true },
		/** 对象 ID：视频 videoId 字符串 / 评论 commentRoute / 弹幕 _id - 非空 */
		targetId: { type: String, required: true },
		/** 意见作者 UID - 非空 */
		uid: { type: Number, required: true },
		/** 意见作者 UUID - 非空 */
		UUID: { type: String, required: true },
		/** 意见正文 - 非空 */
		text: { type: String, required: true },
		/** 创建时间 - 非空 */
		createdAt: { type: Number, required: true },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'review-highlight-comment'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		this.schemaInstance.index({ targetType: 1, targetId: 1, createdAt: -1 })
		this.schemaInstance.index({ uid: 1, editDateTime: -1 })
	}
}
export const ReviewHighlightCommentSchema = new ReviewHighlightCommentSchemaFactory()
