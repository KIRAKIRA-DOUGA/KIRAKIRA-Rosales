import { Schema } from 'mongoose'

/**
 * 视频播放记录数据（用于统计播放量，一人一天看一个视频不管看多少次都只加一次播放量）
 */
class VideoWatchRecordSchemaFactory {
	/** MongoDB Schema */
	schema = {
		/** 用户的 UUID - 非空 */
		UUID: { type: String, required: true, index: true },
		/** 用户的 UID - 非空 */
		uid: { type: Number, required: true, index: true },
		/** 视频 ID (KVID) - 非空 */
		videoId: { type: Number, required: true, index: true },
		/** 最近一次观看的服务器本地日期（YYYY-MM-DD）- 非空 */
		watchDate: { type: String, required: true },
		/** 上述日期首次观看的时间（毫秒时间戳）- 非空 */
		watchDateTime: { type: Number, required: true, index: true },
		/** 系统专用字段-创建时间 - 非空 */
		createDateTime: { type: Number, required: true },
		/** 系统专用字段-创建者 - 非空 */
		createBy: { type: String, required: true },
		/** 系统专用字段-最后编辑时间 - 非空 */
		editDateTime: { type: Number, required: true },
		/** 系统专用字段-最后编辑者 - 非空 */
		editBy: { type: String, required: true },
	}
	/** MongoDB 集合名 */
	collectionName = 'video-watch-record'
	/** Mongoose Schema 实例 */
	schemaInstance = new Schema(this.schema)

	constructor() {
		// 每个用户对每个视频只保留一条观看记录，跨天观看时更新原记录。
		this.schemaInstance.index({ UUID: 1, videoId: 1 }, { unique: true })
	}
}
export const VideoWatchRecordSchema = new VideoWatchRecordSchemaFactory()

