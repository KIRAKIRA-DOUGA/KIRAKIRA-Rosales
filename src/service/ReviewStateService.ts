import { logging } from './loggingService.js'

type ReviewState = { reviewStatus?: string | null; pendingReview?: boolean | null }
type VideoVisibility = ReviewState & { isLocked?: boolean | null; deletedAt?: number | null; videoId?: number }

/** 读取旧稿件状态，显式通过与旧待审标记冲突时保持待审。 @param item 稿件或分 P @returns 有效审核状态 */
export const getReviewStatus = (item: ReviewState): 'pending' | 'approved' | 'rejected' => {
	if (item.reviewStatus === 'rejected') { return 'rejected' }
	if (item.reviewStatus === 'pending' || item.pendingReview === true) { return 'pending' }
	if ((item.reviewStatus ?? 'approved') !== 'approved') { return 'pending' }
	return 'approved'
}

/** 检查稿件是否公开。 @param video 稿件 @returns 是否公开 */
export const isVideoPublic = (video: VideoVisibility): boolean => {
	if ((video.reviewStatus === 'approved' && video.pendingReview === true) || (video.reviewStatus === 'pending' && video.pendingReview === false)) {
		logging('WARN', '稿件审核字段冲突', undefined, { videoId: video.videoId })
	}
	return video.isLocked !== true && (video.deletedAt ?? undefined) === undefined && getReviewStatus(video) === 'approved'
}

/** 检查单个分 P 的审核状态，调用方同时校验整稿可见性。 @param part 分 P @returns 是否通过 */
export const isPartPublic = (part: ReviewState): boolean => getReviewStatus(part) === 'approved'

export const publicPartFilter = {
	pendingReview: { $ne: true },
	$or: [{ reviewStatus: 'approved' }, { reviewStatus: null }],
}

export const publicVideoFilter = { ...publicPartFilter, isLocked: { $ne: true }, deletedAt: null }

/** 同步新审核状态及兼容布尔标记。 @param status 新的审核状态 @returns 可用于覆写的状态字段 */
export const reviewStateFields = (status: ReturnType<typeof getReviewStatus>): { reviewStatus: typeof status; pendingReview: boolean } => ({
	reviewStatus: status,
	pendingReview: status !== 'approved',
})
