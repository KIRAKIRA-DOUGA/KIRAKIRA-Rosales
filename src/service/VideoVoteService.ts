import { isPositiveSafeInteger } from '../common/ValidTool.js'
import type { VideoVoteRequestDto, VideoUpvoteResponseDto, VideoDownvoteResponseDto, VoteDirection } from '../controller/VideoVoteControllerDto.js'
import { countDataFromMongoDB, deleteOneDataFromMongoDB, findOneAndUpdateData4MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoVoteSchema } from '../dbPool/schema/VideoVoteSchema.js'
import { logging } from './loggingService.js'
import { checkUserTokenByUuidService } from './UserService.js'
import { checkVideoExistByKvidService } from './VideoService.js'

/**
 * 对已发布的视频设置赞踩，或按原方向取消赞踩。重复选择时返回成功并标记已选中。
 * @param request 包含视频 ID 的赞踩请求
 * @param uuid 当前用户的 UUID
 * @param token 登录凭据
 * @param direction 要操作的方向，upvote 为赞，downvote 为踩
 * @param active 为 true 时设置该方向，为 false 时取消该方向
 * @returns 操作后的方向、重复选择标记和读取成功时的赞数或踩数
 */
async function setVideoVote(request: VideoVoteRequestDto, uuid: string, token: string, direction: VoteDirection, active: boolean): Promise<VideoUpvoteResponseDto & VideoDownvoteResponseDto> {
	const label = direction === 'upvote' ? '点赞' : '点踩'
	const action = active ? label : `取消${label}`
	try {
		if (!checkVideoVoteRequest(request, uuid, token)) {
			return { success: false, message: `视频${action}失败，参数异常` }
		}
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			return { success: false, message: `视频${action}失败，用户校验未通过` }
		}

		const { videoId } = request
		const { schemaInstance, collectionName } = VideoVoteSchema
		const where = { videoId, UUID: uuid }
		const result: VideoUpvoteResponseDto & VideoDownvoteResponseDto = {
			success: true,
			currentDirection: active ? direction : null,
			message: `视频${action}成功`,
		}
		if (active) {
			const video = await checkVideoExistByKvidService(request)
			if (!video.success || !video.exist) {
				return { success: false, message: `视频${action}失败，未找到已发布的视频` }
			}

			const saved = await findOneAndUpdateData4MongoDB(where, { direction, editDateTime: Date.now() }, schemaInstance, collectionName, { upsert: true, returnDocument: 'before' })
			if (!saved.success) {
				return { success: false, message: `视频${action}失败` }
			}
			if (saved.result?.direction === direction) {
				result.alreadySelected = true
				result.message = `你已经对该视频${label}`
			}
		} else {
			// 旧的取消请求只能清除指定方向，不能删掉后来切换的状态。
			const deleted = await deleteOneDataFromMongoDB({ ...where, direction }, schemaInstance, collectionName)
			if (!deleted.success || !deleted.result?.acknowledged) {
				return { success: false, message: `视频${action}失败` }
			}
			if (deleted.result.deletedCount === 0) {
				// 另一页面可能已取消或改选。只读取当前状态，不补发取消。
				const current = await selectDataFromMongoDB(where, { direction: 1 }, schemaInstance, collectionName, { readPreference: 'primary' })
				result.currentDirection = current.result?.[0]?.direction ?? null
				result.message = '视频赞踩状态已同步'
			}
		}

		try {
			const count = await countDataFromMongoDB({ videoId, direction }, schemaInstance, collectionName, { readPreference: 'primary' })
			if (count.success) {
				if (direction === 'upvote') {
					result.videoUpvoteCount = count.result
				} else {
					result.videoDownvoteCount = count.result
				}
			}
		} catch (error) {
			// 状态已写入。数量读取失败时省略可选字段，避免返回错误的零。
			logging('ERROR', '读取视频赞踩数量失败', error, { videoId })
		}
		return result
	} catch (error) {
		logging('ERROR', `视频${action}失败`, error, { videoId: request?.videoId })
		return { success: false, message: `视频${action}失败` }
	}
}

/**
 * 为视频点赞。
 * @param request 包含视频 ID 的请求
 * @param uuid 用户 UUID
 * @param token 登录凭证
 * @returns 点赞结果和当前数量
 */
export const emitVideoUpvoteService = async (request: VideoVoteRequestDto, uuid: string | undefined, token: string | undefined): Promise<VideoUpvoteResponseDto> =>
	setVideoVote(request, uuid, token, 'upvote', true)

/**
 * 为视频取消点赞。
 * @param request 包含视频 ID 的请求
 * @param uuid 用户 UUID
 * @param token 登录凭证
 * @returns 取消点赞结果和当前数量
 */
export const cancelVideoUpvoteService = async (request: VideoVoteRequestDto, uuid: string | undefined, token: string | undefined): Promise<VideoUpvoteResponseDto> =>
	setVideoVote(request, uuid, token, 'upvote', false)

/**
 * 为视频点踩。
 * @param request 包含视频 ID 的请求
 * @param uuid 用户 UUID
 * @param token 登录凭证
 * @returns 点踩结果和当前数量
 */
export const emitVideoDownvoteService = async (request: VideoVoteRequestDto, uuid: string | undefined, token: string | undefined): Promise<VideoDownvoteResponseDto> =>
	setVideoVote(request, uuid, token, 'downvote', true)

/**
 * 为视频取消点踩。
 * @param request 包含视频 ID 的请求
 * @param uuid 用户 UUID
 * @param token 登录凭证
 * @returns 取消点踩结果和当前数量
 */
export const cancelVideoDownvoteService = async (request: VideoVoteRequestDto, uuid: string | undefined, token: string | undefined): Promise<VideoDownvoteResponseDto> =>
	setVideoVote(request, uuid, token, 'downvote', false)

/**
 * 检查视频 ID 是否为正安全整数，以及是否带有登录凭据。
 * @param request 包含视频 ID 的赞踩请求
 * @param uuid 当前用户的 UUID
 * @param token 登录凭据
 * @returns 视频 ID 合法且两项凭据均已提供时返回 true
 */
const checkVideoVoteRequest = (request: VideoVoteRequestDto, uuid: string | undefined, token: string | undefined): boolean => {
	return isPositiveSafeInteger(request?.videoId) && !!uuid && !!token
}
