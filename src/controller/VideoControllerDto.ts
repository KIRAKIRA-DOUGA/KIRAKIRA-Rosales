import { VideoTag } from './VideoTagControllerDto.js'
import type { VideoTierName } from '../common/VideoTier.js'

export type { VideoTierName } from '../common/VideoTier.js'

/**
 * 单个视频分 P 数据参数
 */
export type VideoPartDto = {
	/** 分 P 顺序 */
	id: number;
	/** 分 P 的稳定标识，用于读取和发送弹幕 */
	partId?: string;
	/** R2 视频素材 ID，用于刷新播放地址 */
	assetId?: string;
	/** 视频分 P 标题 */
	videoPartTitle: string;
	/** 素材实测时长，单位毫秒。历史直链分 P 省略。 */
	duration?: number;
	/** 视频直链 */
	link: string;
	/** 正在转码、尚不可播放的分辨率档位 */
	pendingTiers?: VideoTierName[];
}

/**
 * 上传视频的请求参数
 */
export type UploadVideoRequestDto = {
	/** 每 P 视频的数据 */
	videoPart: (Pick<VideoPartDto, 'id' | 'videoPartTitle'> & {
		/** R2 上传返回的素材 ID */
		assetId: string;
	})[];
	/** 视频标题 */
	title: string;
	/** 上传返回的封面图链接，使用默认封面时填 default */
	image: string;
	/** 创作者 UID */
	uploaderId: number;
	/** 视频所有分 P 的总时长，单位毫秒（ms） */
	duration: number;
	/** 视频描述 */
	description?: string;
	/** 视频分区 */
	videoCategory: string;
	/** 视频版权 */
	copyright: string;
	/** 原作者 */
	originalAuthor?: string;
	/** 原视频链接 */
	originalLink?: string;
	/** 是否发布到动态 */
	pushToFeed: boolean;
	/** 声明为原创 */
	ensureOriginal: boolean;
	/** 视频 TAG */
	videoTagList: VideoTag[];
}

/**
 * 视频上传的返回的参数
 */
export type UploadVideoResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 视频 ID */
	videoId?: number;
}

/**
 * 编辑稿件时单个分 P 的请求参数
 */
export type EditVideoPartDto = {
	/** 稿件已有分 P 的稳定标识 */
	partId?: string;
	/** 视频分 P 标题 */
	videoPartTitle: string;
	/** R2 素材 ID，新增分 P 时必填 */
	assetId?: string;
	/** 历史分 P 的直链，仅用于匹配稿件已有分 P */
	link?: string;
}

/**
 * 编辑视频信息及分 P 的请求载荷
 */
export type EditVideoRequestDto = Omit<UploadVideoRequestDto, 'videoPart' | 'uploaderId' | 'duration'> & {
	/** 视频 ID (KVID) */
	videoId: number;
	/** 创作者加载稿件时看到的审核版本 */
	reviewVersion: number;
	/** 写请求的幂等标识 */
	requestId: string;
	/** 编辑后的完整分 P 顺序，省略时保留原有分 P */
	videoPart?: EditVideoPartDto[];
}

/**
 * 编辑视频信息的请求响应
 */
export type EditVideoResponseDto = UploadVideoResponseDto & {
	/** 审核版本或写入冲突代码 */
	reviewVersion?: number;
	code?: string;
}

/**
 * 展示视频卡片需要的返回参数
 */
export type ThumbVideoResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 获取到的视频数量，如果没获取到则为 0 */
	videosCount: number;
	/** 请求到的视频的数据 */
	videos: {
		/** 视频 ID (KVID) */
		videoId: number;
		/** 视频标题 */
		title: string;
		/** 封面图链接 */
		image?: string;
		/** 视频上传的日期，时间戳格式 */
		uploadDate?: number;
		/** 视频播放量 */
		watchedCount?: number;
		/** 视频作者名 */
		uploader?: string;
		/** 视频作者昵称 */
		uploaderNickname?: string;
		/** 创作者 UID */
		uploaderId?: number;
		/** 视频所有分 P 的总时长，单位毫秒（ms） */
		duration?: number;
		/** 视频描述 */
		description?: string;
		/** 是否被屏蔽 */
		isBlockedByOther?: boolean;
	}[];
}

/**
 * 从视频 ID 获取视频的请求参数
 */
export type GetVideoByKvidRequestDto = {
	/** 视频 ID (KVID) */
	videoId: number;
}

/**
 * 上传视频的用户信息
 */
type UploaderInfoDto = {
	/** 用户 ID */
	uid: number;
	/** 用户名 */
	username: string;
	/** 用户昵称 */
	userNickname?: string;
	/** 用户头像的链接 */
	avatar?: string;
	/** 用户背景图片的链接 */
	userBannerImage?: string;
	/** 用户的个性签名 */
	signature?: string;
	/** 是否正在关注该上传者 */
	isFollowing: boolean;
	/** 上传者是否是自己 */
	isSelf: boolean;
}

/**
 * 用户被屏蔽的状态
 */
type BlockState = { isBlockedByOther: boolean, isBlocked: boolean; isHidden: boolean }

/**
 * 视频信息
 */
type VideoInfo = {
	/** 视频 ID (KVID) */
	videoId: number;
	/** 视频分 P 数据 */
	videoPart: VideoPartDto[];
	/** 视频标题 */
	title: string;
	/** 封面图链接 */
	image?: string;
	/** 视频上传的日期，时间戳格式 */
	uploadDate?: number;
	/** 视频播放量 */
	watchedCount?: number;
	/** 视频作者 ID */
	uploader?: string;
	/** 创作者 UID */
	uploaderId?: number;
	/** 视频作者信息 */
	uploaderInfo?: UploaderInfoDto;
	/** 视频所有分 P 的总时长，单位毫秒（ms） */
	duration?: number;
	/** 视频描述 */
	description?: string;
	/** 视频分区 */
	videoCategory: string;
	/** 视频版权 */
	copyright: string;
	/** 视频 TAG */
	videoTagList: VideoTag[];
	/** 视频点赞数 */
	videoUpvoteCount: number;
	/** 视频点踩数 */
	videoDownvoteCount: number;
	/** 当前用户是否点赞 */
	userHasUpvoted: boolean;
	/** 当前用户是否点踩 */
	userHasDownvoted: boolean;
}

/**
 * 视频页面需要的响应
 */
export type GetVideoByKvidResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 请求到的视频的数据 */
	video?: VideoInfo;
} & BlockState

/**
 * 视频发布者根据 kvid 获取视频详细信息的请求载荷
 */
export type UploaderGetVideoByKvidRequestDto = {
	/** 视频 ID (KVID) */
	videoId: number;
}

/**
 * 视频发布者根据 kvid 获取视频详细信息的请求响应
 */
export type UploaderGetVideoByKvidResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 请求到的视频的数据 */
	video?: Omit<VideoInfo, 'videoPart'> & {
		/** 包含素材标识和待审核状态的创作者分 P 数据 */
		videoPart: (Omit<VideoPartDto, 'pendingTiers'> & {
			/** 待审源各档位的转码状态 */
			pendingTiers?: Partial<Record<VideoTierName, VideoTierState>>;
			/** R2 视频素材 ID */
			assetId?: string;
			/** 分 P 是否待审核 */
			pendingReview?: boolean;
			/** 已发布分 P 尚未审核的标题 */
			pendingTitle?: string;
		})[];
		/** 原作者 */
		originalAuthor?: string;
		/** 原视频链接 */
		originalLink?: string;
		/** 是否发布到动态 */
		pushToFeed: boolean;
		/** 声明为原创 */
		ensureOriginal: boolean;
	};
}

/**
 * 根据视频 ID (KVID) 检查视频是否存在的请求载荷
 */
export type CheckVideoExistRequestDto = {
	/** 视频 ID (KVID) */
	videoId: number;
}

/**
 * 根据视频 ID (KVID) 检查视频是否存在的请求响应
 */
export type CheckVideoExistResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 视频是否存在 */
	exist: boolean;
}

/**
 * 根据视频 ID (KVID) 检查视频是否被屏蔽的请求响应
 */
export type CheckVideoBlockedByKvidResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 是否屏蔽用户 */
	isBlocked?: boolean;
	/** 是否被其他用户屏蔽 */
	isBlockedByOther?: boolean;
	/** 是否被隐藏 */
	isHidden?: boolean;
}

/**
 * 从 UID 获取视频的请求参数
 */
export type GetVideoByUidRequestDto = {
	/** 用户的 UID */
	uid: number;
}

/**
 * 从 UID 获取视频的请求的响应结果
 */
export type GetVideoByUidResponseDto = ThumbVideoResponseDto & BlockState

/**
 * 根据关键字搜索视频的请求参数
 */
export type SearchVideoByKeywordRequestDto = {
	/** 搜索词 */
	keyword: string;
	/** 页码，从 1 开始 */
	page?: number;
	/** 每页最多 50 条 */
	pageSize?: number;
}

/**
 * 根据关键字搜索视频的响应结果
 */
export type SearchVideoByKeywordResponseDto = ThumbVideoResponseDto & {
	/** 当前索引估算的搜索结果总数 */
	approximateTotal?: number;
}

/**
 * 根据视频 TAG ID 搜索视频的请求载荷
 */
export type SearchVideoByVideoTagIdRequestDto = {
	/** TAG ID */
	tagId: UploadVideoRequestDto['videoTagList'][number]['tagId'][];
}

/**
 * 通过视频 TAG ID 获取视频的请求响应
 */
export type SearchVideoByVideoTagIdResponseDto = ThumbVideoResponseDto & {}

/**
 * 删除一个视频的请求载荷
 */
export type DeleteVideoRequestDto = {
	/** 视频 ID (KVID) */
	videoId: number;
}

/**
 * 删除一个视频的请求响应
 */
export type DeleteVideoResponseDto = {
	/** 请求是否成功，成功返回 true，否则返回 false */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
}

/**
 * 等待被审核的视频列表
 */
export type PendingReviewVideoResponseDto = Omit<ThumbVideoResponseDto, 'videos'> & {
	/** 含分 P 预览链接的待审核视频 */
	videos: (ThumbVideoResponseDto['videos'][number] & {
		/** 包含待审核标记的分 P 预览数据 */
		videoPart: (VideoPartDto & {
			/** 分 P 是否待审核 */
			pendingReview?: boolean;
		})[];
		/** 稿件是否待审核，false 表示仅新增分 P 待审核 */
		pendingReview: boolean;
		/** 稿件当前审核版本 */
		reviewVersion?: number;
	})[];
}

/**
 * 单个视频分档的处理状态
 */
export type VideoTierState = 'queued' | 'processing' | 'ready' | 'skipped' | 'failed'

/**
 * 创作者视角下稿件的发布与处理状态
 */
export type SelfVideoPublishStatus = 'locked' | 'rejected' | 'transcoding' | 'transcode_failed' | 'pending_review' | 'published'

/**
 * 创作者单个分 P 的状态摘要
 */
export type SelfVideoPartStatusDto = {
	/** 分 P ID */
	id: number;
	/** 视频分 P 标题 */
	videoPartTitle: string;
	/** 素材整体处理状态 */
	state: 'uploading' | 'queued' | 'processing' | 'failed' | 'ready';
	/** 已就绪可播放的分辨率档位列表 */
	readyTiers: VideoTierName[];
	/** 各分辨率档位当前处理状态 */
	tiers?: Partial<Record<VideoTierName, VideoTierState>>;
	/** 分 P 是否待审核 */
	pendingReview?: boolean;
}

/**
 * 创作者本人稿件状态列表中的单个稿件信息
 */
export type SelfVideoItemDto = {
	/** 视频 ID (KVID) */
	videoId: number;
	/** 视频标题 */
	title: string;
	/** 封面图链接 */
	image?: string;
	/** 视频上传的日期，时间戳格式 */
	uploadDate?: number;
	/** 视频播放量 */
	watchedCount?: number;
	/** 创作者 UID */
	uploaderId?: number;
	/** 视频所有分 P 的总时长，单位毫秒（ms） */
	duration?: number;
	/** 视频描述 */
	description?: string;
	/** 是否待审核 */
	pendingReview: boolean;
	/** 稿件聚合状态 */
	publishStatus: SelfVideoPublishStatus;
	/** 是否仍有高清档位正在后台转码 */
	hdPending: boolean;
	/** 已完成基础档转码的分 P 数量 */
	readyPartCount: number;
	/** 总分 P 数量 */
	totalPartCount: number;
	/** 已就绪的分辨率档位列表 */
	readyTiers: VideoTierName[];
	/** 各分 P 状态摘要 */
	partStatuses: SelfVideoPartStatusDto[];
	/** 已发布稿件中仍待审核的新增分 P 数量 */
	pendingPartCount: number;
}

/**
 * 分页获取当前登录创作者稿件状态的请求载荷
 */
export type GetSelfVideosRequestDto = {
	/** 分页查询 */
	pagination: {
		/** 当前在第几页，从 1 开始 */
		page: number;
		/** 一页显示多少条 */
		pageSize: number;
	};
}

/**
 * 分页获取当前登录创作者稿件状态的请求响应
 */
export type GetSelfVideosResponseDto = {
	/** 是否请求成功 */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
	/** 创作者名下的稿件总数（不受分页影响） */
	videosCount: number;
	/** 当前页的稿件列表 */
	videos: SelfVideoItemDto[];
}

/**
 * 申请视频或封面素材上传凭证的请求响应
 */
export type VideoAssetUploadResponseDto = {
	/** 是否成功获取上传方式 */
	success: boolean;
	/** 旧版客户端使用的上传协议标识，视频分片为 r2，COS 图片上传为 cos。 */
	provider?: 'r2' | 'cos';
	/** 视频原片的对象存储提供商。 */
	storageProvider?: 'r2' | 'cos';
	/** 失败原因 */
	message?: string;
	/** 视频上传会话已失效、达到会话限额或视频存储连接超时 */
	code?: 'upload_session_expired' | 'upload_limit_exceeded' | 'upload_storage_timeout';
	/** 投稿或续期时使用的素材标识 */
	assetId?: string;
	/** 续传时发现源文件已完成上传 */
	uploaded?: boolean;
	/** 已确认的 COS 对象版本 ID，仅封面使用 */
	versionId?: string;
	/** R2 上传代次 */
	uploadId?: string;
	/** R2 分片上传的标准分片字节数，最后一片可以更小 */
	partSize?: number;
	/** R2 分片上传的分片总数 */
	partCount?: number;
	/** 续传时由 R2 确认的已上传分片 */
	uploadedParts?: VideoAssetUploadPartDto[];
	/** R2 上传对象的 ETag */
	etag?: string;
	/** R2 原片对象大小 */
	size?: number;
	/** COS 地域，仅封面使用 */
	region?: string;
	/** COS 桶名，仅封面使用 */
	bucket?: string;
	/** 允许写入的唯一对象 */
	key?: string;
	/** 封面的公开 JPEG 地址 */
	image?: string;
	/** COS SDK 临时凭证，有效时间以秒为单位 */
	authorization?: {
		TmpSecretId: string;
		TmpSecretKey: string;
		SecurityToken: string;
		StartTime: number;
		ExpiredTime: number;
	};
}

/**
 * R2 已上传分片的编号和 ETag
 */
export type VideoAssetUploadPartDto = {
	/** 从 1 开始的分片编号 */
	partNumber: number;
	/** R2 返回的分片 ETag */
	etag: string;
}

/**
 * 批量获取 R2 分片上传链接的结果
 */
export type VideoAssetUploadPartResponseDto = {
	/** 是否成功签发上传链接 */
	success: boolean;
	/** 失败原因 */
	message?: string;
	/** 按分片编号索引的短期上传地址 */
	uploadUrls?: Record<number, string>;
}

/**
 * 确认 R2 视频或封面 COS 素材上传完成的请求参数
 */
export type CompleteVideoAssetRequestDto = {
	/** COS 封面对象版本 ID */
	versionId?: string;
	/** R2 视频上传代次 */
	uploadId?: string;
	/** R2 客户端看到的对象大小 */
	size?: number;
	/** 分片上传完成时回传的完整分片清单 */
	parts?: VideoAssetUploadPartDto[];
}

/**
 * 确认视频素材上传完成的响应
 */
export type CompleteVideoAssetResponseDto = {
	/** 请求是否成功 */
	success: boolean;
	/** 附加的文本消息 */
	message: string;
	/** 可以使用同一份分片清单重试确认 */
	code?: 'upload_confirmation_retryable';
	/** 视频是否已加入转码队列，封面处理成功时为兼容现有客户端也返回 true */
	queued?: boolean;
	/** 转码任务标识 */
	attempt?: string;
}

/**
 * 审核稿件或稿件新增分 P 的请求载荷
 */
export type ApprovePendingReviewVideoRequestDto = {
	/** 视频 ID (KVID) */
	videoId: number;
}

/**
 * 审核稿件或稿件新增分 P 的请求响应
 */
export type ApprovePendingReviewVideoResponseDto = {
	/** 请求是否成功，成功返回 true，否则返回 false */
	success: boolean;
	/** 附加的文本消息 */
	message?: string;
}
