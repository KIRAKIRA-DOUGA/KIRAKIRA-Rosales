export const CURRENT_VIDEO_TIERS = ['540p', '720p', '1080p'] as const
export const BASE_VIDEO_TIER = CURRENT_VIDEO_TIERS[0]
export const LEGACY_BASE_VIDEO_TIER = '480p'
export const VIDEO_TIERS = [LEGACY_BASE_VIDEO_TIER, ...CURRENT_VIDEO_TIERS] as const

export type CurrentVideoTierName = typeof CURRENT_VIDEO_TIERS[number]
export type VideoTierName = typeof VIDEO_TIERS[number]

/**
 * 判断请求指定的档位是否由当前 Carbon 镜像支持。
 * @param tier 要校验的档位名
 * @returns 是否属于当前档位
 */
export const isCurrentVideoTier = (tier: string): tier is CurrentVideoTierName =>
	CURRENT_VIDEO_TIERS.some(current => current === tier)

/**
 * 读取素材所属代次的基础档，兼容已有的 480p 素材。
 * @param tiers 素材记录中的分档
 * @returns 本次上传的基础档名
 */
export const getVideoBaseTier = (tiers?: Partial<Record<VideoTierName, unknown>> | null): typeof BASE_VIDEO_TIER | typeof LEGACY_BASE_VIDEO_TIER =>
	!tiers?.[BASE_VIDEO_TIER] && tiers?.[LEGACY_BASE_VIDEO_TIER] ? LEGACY_BASE_VIDEO_TIER : BASE_VIDEO_TIER
