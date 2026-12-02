/**
 * 视频数据
 */
export const VideoDocument = {
	/** Elasticsearch 索引模板 */
	schema: {
		/** 视频标题 - 非空 */
		title: { type: String, required: true as const },
		/** 视频描述 */
		description: { type: String, required: false as const },
		/** KVID 视频 ID - 非空 */
		kvid: { type: Number, required: true as const },
		/** 视频分区 - 非空 */
		videoCategory: { type: String, required: true as const },
	},
	/** Elasticsearch 索引名 */
	indexName: 'search-kirakira-video-elasticsearch',
}
