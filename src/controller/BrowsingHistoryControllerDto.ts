import { ThumbVideoResponseDto } from './VideoControllerDto.js'

/**
 * 浏览的内容的类型
 */
export type BrowsingHistoryCategory = 'video' | 'photo' | 'comment'

/**
 * 用户浏览历史
 */
type BrowsingHistory = {
	/** 用户的 UUID - 非空 */
	uuid: string;
	/** 浏览的内容的类型，比如说 video, photo 等 - 非空 */
	category: BrowsingHistoryCategory;
	/** 浏览的内容的唯一 ID - 非空 */
	id: string;
	/** 浏览的定位锚点，如果是视频就是播放时间，如果是相册可能是上次浏览到相册第n张图片，为了兼容性使用 String */
	anchor?: string;
}

/**
 * 创建用户浏览历史的请求载荷
 */
export type CreateOrUpdateBrowsingHistoryRequestDto = BrowsingHistory & {}

/**
 * 创建用户浏览历史的请求响应
 */
export type CreateOrUpdateBrowsingHistoryResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 如果成功，返回创建的这个浏览历史数据 */
	result?: BrowsingHistory;
}

/**
 * 获取用户浏览历史的请求载荷
 * 主要是用爱装过滤条件
 */
export type GetUserBrowsingHistoryWithFilterRequestDto = {
	/** 过滤条件 - 视频标题 */
	videoTitle?: string;
}

/**
 * 获取用户浏览历史的请求响应，全部或过滤后的用户浏览历史
 */
export type GetUserBrowsingHistoryWithFilterResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 浏览历史与对应的视频信息，视频时长以毫秒为单位 */
	result?: (Pick<BrowsingHistory, 'category'> & {
		/** 历史记录中的 KVID */
		id: number;
		/** 最后更新时间 */
		lastUpdateDateTime: number;
	} & ({
		/** 稿件当前不可公开，仅保留历史占位信息 */
		unavailable: true;
	} | ({
		/** 稿件当前可公开 */
		unavailable?: false;
		/** 观看进度 */
		anchor?: string;
	} & ThumbVideoResponseDto['videos'][number])))[];
}
