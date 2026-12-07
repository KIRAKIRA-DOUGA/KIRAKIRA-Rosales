/**
 * 点赞通知的媒体性质
 */
export type UpvoteNotificationCategory = 'video' | 'video_comment'

/**
 * 创建或恢复点赞通知的请求载荷（服务间内部调用）
 */
export type CreateOrRestoreUpvoteNotificationRequestDto = {
	/** 通知接收者 UUID */
	receiverUuid: string;
	/** 通知接收者 UID */
	receiverUid: number;
	/** 点赞者 UUID */
	likerUuid: string;
	/** 点赞者 UID */
	likerUid: number;
	/** 媒体性质 */
	category: UpvoteNotificationCategory;
	/** 视频 ID */
	videoId: number;
	/** 评论 ID（仅 video_comment） */
	commentId?: string;
}

/**
 * 创建或恢复点赞通知的响应
 */
export type CreateOrRestoreUpvoteNotificationResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message: string;
}

/**
 * 软删点赞通知的请求载荷（服务间内部调用）
 */
export type SoftDeleteUpvoteNotificationRequestDto = {
	/** 通知接收者 UUID */
	receiverUuid: string;
	/** 点赞者 UUID */
	likerUuid: string;
	/** 媒体性质 */
	category: UpvoteNotificationCategory;
	/** 视频 ID */
	videoId: number;
	/** 评论 ID（仅 video_comment） */
	commentId?: string;
}

/**
 * 软删点赞通知的响应
 */
export type SoftDeleteUpvoteNotificationResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message: string;
}

/**
 * 按视频或评论级联软删点赞通知的响应
 */
export type CascadeSoftDeleteUpvoteNotificationResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message: string;
}

/**
 * 单条点赞通知（列表项）
 * 对外不返回 UUID，仅暴露 UID；点赞者展示信息与全站用户字段命名一致
 */
export type UpvoteNotificationItemDto = {
	/** 通知编号（MongoDB _id） */
	notificationId: string;
	/** 接收者 UID */
	receiverUid: number;
	/** 点赞者 UID */
	likerUid: number;
	/** 点赞者用户名 */
	username?: string;
	/** 点赞者昵称 */
	userNickname?: string;
	/** 点赞者头像链接 */
	avatar?: string;
	/** 媒体性质 */
	category: UpvoteNotificationCategory;
	/** 目标编号 */
	targetId: string;
	/** 视频 ID */
	videoId: number;
	/** 评论 ID（仅 video_comment） */
	commentId?: string;
	/** 是否已读 */
	isRead: boolean;
	/** 最近点赞时间 */
	upvoteTime: number;
	/** 创建时间 */
	createDateTime: number;
}

/**
 * 获取点赞通知列表的请求载荷
 */
export type GetUpvoteNotificationListRequestDto = {
	/**
	 * 是否已读：false = 未读，true = 已读；
	 * 不传则返回全部（仍过滤 block/hide，且不含软删）
	 */
	isRead?: boolean;
	/** 可选，按 category 过滤 */
	category?: UpvoteNotificationCategory;
	/** 分页查询 */
	pagination: {
		/** 当前在第几页 */
		page: number;
		/** 一页显示多少条 */
		pageSize: number;
	};
}

/**
 * 获取点赞通知列表的响应
 */
export type GetUpvoteNotificationListResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 符合条件的总数（已应用 block/hide 过滤） */
	count?: number;
	/** 通知列表 */
	result?: UpvoteNotificationItemDto[];
}

/**
 * 获取未读点赞通知数的请求载荷
 */
export type GetUnreadUpvoteNotificationCountRequestDto = {
	/** 可选，按 category 过滤；不传则统计全部 */
	category?: UpvoteNotificationCategory;
}

/**
 * 获取未读点赞通知数的响应
 */
export type GetUnreadUpvoteNotificationCountResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 未读数（已应用 block/hide 过滤） */
	count?: number;
}

/**
 * 按通知编号标记已读的请求载荷
 */
export type MarkUpvoteNotificationReadByIdsRequestDto = {
	/** 通知编号列表 */
	notificationIds: string[];
}

/**
 * 按通知编号标记已读的响应
 */
export type MarkUpvoteNotificationReadByIdsResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 成功标为已读的 ID */
	markedIds?: string[];
	/** 因 block/hide 被过滤而未标记的 ID */
	skippedFilteredIds?: string[];
	/** 已软删而未标记的 ID */
	skippedDeletedIds?: string[];
	/** 不存在或不属于当前用户的 ID */
	skippedForbiddenOrMissingIds?: string[];
}

/**
 * 全部已读的请求载荷
 */
export type MarkAllUpvoteNotificationReadRequestDto = {
	/** 可选，只清某一 category */
	category?: UpvoteNotificationCategory;
}

/**
 * 全部已读的响应
 */
export type MarkAllUpvoteNotificationReadResponseDto = {
	/** 执行结果 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 实际标记为已读的数量 */
	markedCount?: number;
}
