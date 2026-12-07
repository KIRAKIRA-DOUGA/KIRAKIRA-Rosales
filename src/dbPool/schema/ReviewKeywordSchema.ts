import { Schema } from 'mongoose'

/**
 * 评论/弹幕审核关键词库
 */
class ReviewKeywordSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 规范化后的关键词（trim + 小写）- 非空 - 唯一 */
		keyword: { type: String, required: true, unique: true },
		/** 是否启用 - 非空 */
		enabled: { type: Boolean, required: true, default: true },
		/** 创建者 UID */
		createdByUid: { type: Number, required: true },
		/** 创建者 UUID */
		createdByUUID: { type: String, required: true },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'review-keyword'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		this.schemaInstance.index({ enabled: 1 })
	}
}
export const ReviewKeywordSchema = new ReviewKeywordSchemaFactory()
