import { ClientSession } from 'mongoose'
import { countDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { publicVideoFilter } from './ReviewStateService.js'

/**
 * 从 MongoDB 主节点确认稿件仍可公开，用于历史和互动等不需要稿件详情的接口。
 * @param videoId 稿件 KVID
 * @param session 调用方已有的事务
 * @returns 稿件当前可公开时返回 true
 */
export const isPublicVideoId = async (videoId: number, session?: ClientSession): Promise<boolean> => {
	if (!Number.isSafeInteger(videoId) || videoId < 1) { return false }
	const counted = await countDataFromMongoDB(
		{ ...publicVideoFilter, videoId }, VideoSchema.schemaInstance, VideoSchema.collectionName,
		{ readPreference: 'primary', session, preserveError: true },
	)
	return counted.success && counted.result === 1
}
