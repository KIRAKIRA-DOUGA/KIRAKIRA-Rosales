/**
 * 视频审核卡片
 */
export type ReviewVideoItemDto = {
	/** 视频 ID (KVID) */
	videoId: number
	/** 视频标题 */
	title: string
	/** 封面图链接 */
	image?: string
	/** 上传时间戳 */
	uploadDate?: number
	/** 播放量 */
	watchedCount?: number
	/** 上传者昵称/用户名 */
	uploader?: string
	/** 上传者 UID */
	uploaderId?: number
	/** 时长 ms */
	duration?: number
	/** 描述 */
	description?: string
	/** 分 P */
	videoPart?: {
		id: number
		videoPartTitle: string
		link: string
		editDateTime?: number
	}[]
	/** 领取人 UID */
	reviewClaimedByUid?: number
	/** 领取时间 */
	reviewClaimedAt?: number
	/** 是否高亮 */
	reviewHighlighted: boolean
	/** 高亮操作者 UID */
	reviewHighlightedByUid?: number
	/** 高亮时间 */
	reviewHighlightedAt?: number
}

/**
 * 随机/指定领取或 mine 的视频审核响应
 */
export type ReviewVideoClaimResponseDto = {
	success: boolean
	message?: string
	/** 池空或手空时为 null */
	video: ReviewVideoItemDto | null
}

/**
 * 视频高亮池列表响应
 */
export type ReviewVideoHighlightListResponseDto = {
	success: boolean
	message?: string
	videosCount: number
	videos: ReviewVideoItemDto[]
}

/**
 * 指定视频 ID 的审核写操作请求
 */
export type ReviewVideoByIdRequestDto = {
	videoId: number
}

/**
 * 驳回视频请求
 */
export type RejectReviewVideoRequestDto = {
	videoId: number
	/** 驳回理由，trim 后非空 */
	reason: string
}

/**
 * 简单写操作响应
 */
export type ReviewSimpleResponseDto = {
	success: boolean
	message?: string
}

/**
 * 审核关键词条目
 */
export type ReviewKeywordItemDto = {
	/** 关键词 ID（Mongo _id 字符串） */
	keywordId: string
	/** 规范化关键词 */
	keyword: string
	/** 是否启用 */
	enabled: boolean
	/** 创建者 UID */
	createdByUid: number
	/** 最后编辑时间 */
	editDateTime: number
}

/**
 * 关键词列表响应
 */
export type ReviewKeywordListResponseDto = {
	success: boolean
	message?: string
	keywordsCount: number
	keywords: ReviewKeywordItemDto[]
}

/**
 * 创建关键词请求
 */
export type CreateReviewKeywordRequestDto = {
	keyword: string
}

/**
 * 更新关键词请求
 */
export type UpdateReviewKeywordRequestDto = {
	keywordId: string
	/** 启停 */
	enabled?: boolean
	/** 修正关键词原文（将重新规范化） */
	keyword?: string
}

/**
 * 删除关键词请求
 */
export type DeleteReviewKeywordRequestDto = {
	keywordId: string
}

/**
 * 评论审核卡片
 */
export type ReviewCommentItemDto = {
	commentRoute: string
	videoId: number
	uid: number
	UUID: string
	emitTime: number
	text: string
	commentIndex: number
	reviewMatchedKeywords?: string[]
	reviewClaimedByUid?: number
	reviewClaimedAt?: number
	reviewHighlighted: boolean
	reviewHighlightedByUid?: number
	reviewHighlightedAt?: number
}

/**
 * 弹幕审核卡片
 */
export type ReviewDanmakuItemDto = {
	danmakuId: string
	videoId: number
	uid: number
	UUID: string
	time: number
	text: string
	color: string
	fontSize: string
	mode: string
	enableRainbow?: boolean
	reviewMatchedKeywords?: string[]
	reviewClaimedByUid?: number
	reviewClaimedAt?: number
	reviewHighlighted: boolean
	reviewHighlightedByUid?: number
	reviewHighlightedAt?: number
}

/**
 * 评论领取/mine 响应
 */
export type ReviewCommentClaimResponseDto = {
	success: boolean
	message?: string
	comment: ReviewCommentItemDto | null
}

/**
 * 弹幕领取/mine 响应
 */
export type ReviewDanmakuClaimResponseDto = {
	success: boolean
	message?: string
	danmaku: ReviewDanmakuItemDto | null
}

/**
 * 评论高亮池列表
 */
export type ReviewCommentHighlightListResponseDto = {
	success: boolean
	message?: string
	commentsCount: number
	comments: ReviewCommentItemDto[]
}

/**
 * 弹幕高亮池列表
 */
export type ReviewDanmakuHighlightListResponseDto = {
	success: boolean
	message?: string
	danmakusCount: number
	danmakus: ReviewDanmakuItemDto[]
}

/**
 * 按评论路由操作
 */
export type ReviewCommentByRouteRequestDto = {
	commentRoute: string
}

/**
 * 按弹幕 ID 操作
 */
export type ReviewDanmakuByIdRequestDto = {
	danmakuId: string
}

/**
 * 驳回评论
 */
export type RejectReviewCommentRequestDto = {
	commentRoute: string
	reason: string
}

/**
 * 驳回弹幕
 */
export type RejectReviewDanmakuRequestDto = {
	danmakuId: string
	reason: string
}

/** 高亮意见目标类型 */
export type ReviewHighlightTargetType = 'video' | 'comment' | 'danmaku'

/**
 * 高亮意见条目
 */
export type ReviewHighlightCommentItemDto = {
	/** 意见 Mongo _id */
	highlightCommentId: string
	targetType: ReviewHighlightTargetType
	targetId: string
	uid: number
	UUID: string
	text: string
	createdAt: number
	editDateTime: number
}

/**
 * 高亮意见列表请求（query）
 */
export type GetReviewHighlightCommentListRequestDto = {
	targetType: ReviewHighlightTargetType
	targetId: string
}

/**
 * 高亮意见列表响应
 */
export type ReviewHighlightCommentListResponseDto = {
	success: boolean
	message?: string
	commentsCount: number
	comments: ReviewHighlightCommentItemDto[]
}

/**
 * 发表高亮意见
 */
export type EmitReviewHighlightCommentRequestDto = {
	targetType: ReviewHighlightTargetType
	targetId: string
	text: string
}

/**
 * 更新高亮意见（仅作者）
 */
export type UpdateReviewHighlightCommentRequestDto = {
	highlightCommentId: string
	text: string
}

/**
 * 删除高亮意见
 */
export type DeleteReviewHighlightCommentRequestDto = {
	highlightCommentId: string
}

/**
 * 审核日志列表请求（query）
 */
export type GetReviewLogListRequestDto = {
	targetType?: string
	targetId?: string
	page?: number
	pageSize?: number
}

/**
 * 审核日志条目
 */
export type ReviewLogItemDto = {
	logId: string
	targetType: string
	targetId: string
	action: string
	reviewerUid: number
	reviewerUUID: string
	extra?: Record<string, unknown>
	editDateTime: number
}

/**
 * 审核日志列表响应
 */
export type ReviewLogListResponseDto = {
	success: boolean
	message?: string
	logsCount: number
	logs: ReviewLogItemDto[]
}

/** 申诉目标类型 */
export type ReviewAppealTargetType = 'video' | 'comment' | 'danmaku'

/** 申诉状态 */
export type ReviewAppealStatus = 'open' | 'approved' | 'rejected'

/**
 * 申诉单卡片
 */
export type ReviewAppealItemDto = {
	appealId: string
	targetType: ReviewAppealTargetType
	targetId: string
	applicantUid: number
	applicantUUID: string
	appealReason: string
	rejectReasonSnapshot: string
	originalRejectedByUid?: number
	status: ReviewAppealStatus
	reviewClaimedByUid?: number
	reviewClaimedAt?: number
	adminDecisionReason?: string
	createdAt: number
	editDateTime: number
}

/**
 * 创建申诉
 */
export type CreateReviewAppealRequestDto = {
	targetType: ReviewAppealTargetType
	targetId: string
	appealReason: string
}

/**
 * 按申诉 ID 操作
 */
export type ReviewAppealByIdRequestDto = {
	appealId: string
}

/**
 * 驳回申诉
 */
export type RejectReviewAppealRequestDto = {
	appealId: string
	reason: string
}

/**
 * 申诉领取 / admin mine 响应
 */
export type ReviewAppealClaimResponseDto = {
	success: boolean
	message?: string
	appeal: ReviewAppealItemDto | null
}

/**
 * 申诉列表响应
 */
export type ReviewAppealListResponseDto = {
	success: boolean
	message?: string
	appealsCount: number
	appeals: ReviewAppealItemDto[]
}

/**
 * 已驳回内容摘要（便于发起申诉）
 */
export type ReviewRejectedContentItemDto = {
	targetType: ReviewAppealTargetType
	targetId: string
	textOrTitle: string
	reviewRejectReason: string
	reviewRejectedAt?: number
}

/**
 * 已驳回内容摘要列表
 */
export type ReviewRejectedContentListResponseDto = {
	success: boolean
	message?: string
	itemsCount: number
	items: ReviewRejectedContentItemDto[]
}
