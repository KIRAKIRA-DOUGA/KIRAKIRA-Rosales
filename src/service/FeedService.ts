import { ClientSession, InferSchemaType, PipelineStage } from 'mongoose'
import { AddNewUid2FeedGroupRequestDto, AddNewUid2FeedGroupResponseDto, AdministratorApproveFeedGroupInfoChangeRequestDto, AdministratorApproveFeedGroupInfoChangeResponseDto, AdministratorDeleteFeedGroupRequestDto, AdministratorDeleteFeedGroupResponseDto, CreateFeedGroupRequestDto, CreateFeedGroupResponseDto, CreateOrEditFeedGroupInfoRequestDto, CreateOrEditFeedGroupInfoResponseDto, DeleteFeedGroupRequestDto, DeleteFeedGroupResponseDto, FOLLOWING_TYPE, type FeedGroup as PublicFeedGroup, FollowingUploaderRequestDto, FollowingUploaderResponseDto, GetFeedContentRequestDto, GetFeedContentResponseDto, GetFeedGroupCoverUploadSignedUrlResponseDto, UpdateFeedGroupCoverRequestDto, UpdateFeedGroupCoverResponseDto, GetFeedGroupListResponseDto, GetFollowListRequestDto, GetFollowListResponseDto, GetFollowStatsRequestDto, GetFollowStatsResponseDto, RemoveUidFromFeedGroupRequestDto, RemoveUidFromFeedGroupResponseDto, UnfollowingUploaderRequestDto, UnfollowingUploaderResponseDto } from '../controller/FeedControllerDto.js'
import { FeedGroupSchema, FollowingSchema, UnfollowingSchema } from '../dbPool/schema/FeedSchema.js'
import { UserAuthSchema, UserSettingsSchema } from '../dbPool/schema/UserSchema.js'
import { checkUserExistsByUuidService, checkUserTokenByUuidService, getUserUid, getUserUuid } from './UserService.js'
import { QueryType, SelectType, UpdateType } from '../dbPool/DbClusterPoolTypes.js'
import { deleteOneDataFromMongoDB, findOneAndUpdateData4MongoDB, insertData2MongoDB, selectDataByAggregateFromMongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { abortAndEndSession, commitAndEndSession, createAndStartSession } from '../common/MongoDBSessionTool.js'
import { v4 as uuidV4 } from 'uuid'
import { generateSecureRandomString } from '../common/RandomTool.js'
import { createCloudflareImageUploadSignedUrl } from '../cloudflare/index.js'
import { VideoSchema } from '../dbPool/schema/VideoSchema.js'
import { logging } from './loggingService.js'

type MemberAccount = Pick<InferSchemaType<typeof UserAuthSchema.schemaInstance>, 'uid' | 'UUID'>
const memberAccountFields: SelectType<MemberAccount> = { _id: 0, uid: 1, UUID: 1 }

const publicFeedGroupFields: SelectType<PublicFeedGroup> = {
	_id: 0,
	feedGroupUuid: 1, // 动态分组的 UUID
	feedGroupName: 1, // 动态分组的名称
	feedGroupCreatorUid: 1, // 动态分组创建者的公开 UID
	uidList: 1, // 动态分组中成员的公开 UID
	customCover: 1, // 动态分组的自定义封面
	editDateTime: 1, // 系统专用字段-最后编辑时间
	createDateTime: 1, // 系统专用字段-创建时间
}

/**
 * 用户关注一个创作者
 * @param followingUploaderRequest 用户关注一个创作者的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 用户关注一个创作者的请求响应
 */
export const followingUploaderService = async (followingUploaderRequest: FollowingUploaderRequestDto, uuid: string, token: string): Promise<FollowingUploaderResponseDto> => {
	try {
		if (!checkFollowingUploaderRequest(followingUploaderRequest)) {
			logging('ERROR', '关注用户失败：参数不合法。')
			return { success: false, message: '关注用户失败：参数不合法。' }
		}

		const now = new Date().getTime()
		const followerUuid = uuid
		const { followingUid } = followingUploaderRequest

		const followingUuid = await getUserUuid(followingUid) as string

		if (followerUuid === followingUuid) {
			logging('ERROR', '关注用户失败，不能自己关注自己。')
			return { success: false, message: '关注用户失败：不能自己关注自己。' }
		}

		if (!(await checkUserTokenByUuidService(followerUuid, token)).success) {
			logging('ERROR', '关注用户失败，非法用户。')
			return { success: false, message: '关注用户失败，非法用户' }
		}

		const checkFollowingUuidResult = await checkUserExistsByUuidService({ uuid: followingUuid })
		if (!checkFollowingUuidResult.success || (checkFollowingUuidResult.success && !checkFollowingUuidResult.exists)) {
			logging('ERROR', '关注用户失败，被关注用户不存在。')
			return { success: false, message: '关注用户失败，被关注用户不存在。' }
		}

		const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema
		type Following = InferSchemaType<typeof followingSchemaInstance>

		const getFollowingDataWhere: QueryType<Following> = {
			followerUuid,
			followingUuid,
		}

		const getFollowingDataSelect: SelectType<Following> = {
			followerUuid: 1,
			followingUuid: 1,
		}

		const session = await createAndStartSession()
		if (!session) {
			return { success: false, message: '关注用户失败，请稍后再试' }
		}

		const getFollowingData = await selectDataFromMongoDB<Following>(getFollowingDataWhere, getFollowingDataSelect, followingSchemaInstance, followingCollectionName, { session })
		const getFollowingDataResult = getFollowingData.result
		if (getFollowingDataResult.length > 0) {
			await abortAndEndSession(session)
			logging('ERROR', '关注用户失败，用户已被关注。')
			return { success: false, message: '关注用户失败，用户已被关注。' }
		}

		const followingData: Following = {
			followerUuid,
			followingUuid,
			followingType: FOLLOWING_TYPE.normal,
			isFavorite: false,
			followingEditDateTime: now,
			followingCreateTime: now,
		}

		const insertFollowingDataResult = await insertData2MongoDB<Following>(followingData, followingSchemaInstance, followingCollectionName, { session })

		if (!insertFollowingDataResult.success) {
			await abortAndEndSession(session)
			logging('ERROR', '关注用户失败，插入数据失败。')
			return { success: false, message: '关注用户失败，插入数据失败。' }
		}

		await commitAndEndSession(session)
		return { success: true, message: '关注用户成功！' }
	} catch (error) {
		logging('ERROR', '关注用户时出错：未知原因。', error)
		return { success: false, message: '关注用户时出错：未知原因。' }
	}
}

/**
 * 用户取消关注一个创作者
 * @param followingUploaderRequest 用户取消关注一个创作者的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 用户取消关注一个创作者的请求响应
 */
export const unfollowingUploaderService = async (unfollowingUploaderRequest: UnfollowingUploaderRequestDto, uuid: string, token: string): Promise<UnfollowingUploaderResponseDto> => {
	try {
		if (!checkUnfollowingUploaderRequest(unfollowingUploaderRequest)) {
			logging('ERROR', '取消关注用户失败，参数不合法。')
			return { success: false, message: '取消关注用户失败：参数不合法。' }
		}

		const now = new Date().getTime()
		const followerUuid = uuid
		const { unfollowingUid } = unfollowingUploaderRequest

		const unfollowingUuid = await getUserUuid(unfollowingUid) as string

		if (followerUuid === unfollowingUuid) {
			logging('ERROR', '取消关注用户失败，不能取消关注自己。')
			return { success: false, message: '取消关注用户失败：不能取消关注自己。' }
		}

		if (!(await checkUserTokenByUuidService(followerUuid, token)).success) {
			logging('ERROR', '取消关注用户失败，非法用户。')
			return { success: false, message: '取消关注用户失败，非法用户' }
		}

		const checkFollowingUuidResult = await checkUserExistsByUuidService({ uuid: unfollowingUuid })
		if (!checkFollowingUuidResult.success || (checkFollowingUuidResult.success && !checkFollowingUuidResult.exists)) {
			logging('ERROR', '取消关注用户失败，被关注用户不存在。')
			return { success: false, message: '取消关注用户失败，被关注用户不存在。' }
		}

		const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema
		const { collectionName: unfollowingCollectionName, schemaInstance: unfollowingSchemaInstance } = UnfollowingSchema
		type Following = InferSchemaType<typeof followingSchemaInstance>
		type Unfollowing = InferSchemaType<typeof unfollowingSchemaInstance>

		const followingWhere: QueryType<Following> = {
			followerUuid,
			followingUuid: unfollowingUuid,
		}
		const followingSelect: SelectType<Following> = {
			followerUuid: 1,
			followingUuid: 1,
			followingType: 1,
			isFavorite: 1,
			followingEditDateTime: 1,
			followingCreateTime: 1,
		}

		const session = await createAndStartSession()
		if (!session) {
			return { success: false, message: '取消关注用户失败，请稍后再试' }
		}

		const selectUnfollowingDataResult = await selectDataFromMongoDB<Following>(followingWhere, followingSelect, followingSchemaInstance, followingCollectionName, { session })
		const selectUnfollowingData = selectUnfollowingDataResult.result?.[0]

		if (!selectUnfollowingDataResult.success || selectUnfollowingDataResult.result.length !== 1 || !selectUnfollowingData) {
			await abortAndEndSession(session)
			logging('ERROR', '取消关注用户失败，读取关注数据失败。')
			return { success: false, message: '取消关注用户失败，读取关注数据失败。' }
		}

		const unfollowingData: Unfollowing = {
			...selectUnfollowingData,
			unfollowingReasonType: 'normal',
			unfollowingDateTime: now,
			unfollowingEditDateTime: now,
			unfollowingCreateTime: now,
		}

		const insertUnfollowingDataResult = await insertData2MongoDB<Unfollowing>(unfollowingData, unfollowingSchemaInstance, unfollowingCollectionName, { session })

		if (!insertUnfollowingDataResult.success) {
			await abortAndEndSession(session)
			logging('ERROR', '取消关注用户失败，记录处理失败。')
			return { success: false, message: '取消关注用户失败，记录处理失败。' }
		}

		const deleteFollowingDataResult = await deleteOneDataFromMongoDB<Following>(followingWhere, followingSchemaInstance, followingCollectionName, { session })

		if (!deleteFollowingDataResult.success) {
			await abortAndEndSession(session)
			logging('ERROR', '取消关注用户失败，删除关注记录失败。')
			return { success: false, message: '取消关注用户失败，删除关注记录失败。' }
		}

		await commitAndEndSession(session)
		return { success: true, message: '取消关注用户成功！' }
	} catch (error) {
		logging('ERROR', '取消关注用户时出错：未知原因。', error)
		return { success: false, message: '取消关注用户时出错：未知原因。' }
	}
}

/**
 * 创建动态分组
 * @param createFeedGroupRequest 创建动态分组的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 创建动态分组的请求响应
 */
export const createFeedGroupService = async (createFeedGroupRequest: CreateFeedGroupRequestDto, uuid: string, token: string): Promise<CreateFeedGroupResponseDto> => {
	try {
		if (!checkCreateFeedGroupRequest(createFeedGroupRequest)) {
			logging('ERROR', '创建动态分组失败，参数不合法。')
			return { success: false, tooManyUidInOnce: false, message: '创建动态分组失败，参数不合法。' }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '创建动态分组失败，非法用户。')
			return { success: false, tooManyUidInOnce: false, message: '创建动态分组失败，非法用户' }
		}

		const { feedGroupName, withUidList = [] } = createFeedGroupRequest
		if (withUidList.length > 50) {
			logging('ERROR', '创建动态分组失败，一次性添加的 UID 太多了')
			return { success: false, tooManyUidInOnce: true, message: '创建动态分组失败，一次性添加的 UID 太多了' }
		}

		const feedGroupCreatorUid = await getUserUid(uuid)
		if (!Number.isSafeInteger(feedGroupCreatorUid) || feedGroupCreatorUid <= 0) {
			return { success: false, tooManyUidInOnce: false, message: '创建动态分组失败，无法取得创建者的 UID' }
		}
		const requestedUids = [...new Set(withUidList)]
		let accounts: MemberAccount[] = []
		if (requestedUids.length > 0) {
			const memberAccountWhere: QueryType<MemberAccount> = { uid: { $in: requestedUids } }
			const memberAccountResult = await selectDataFromMongoDB<MemberAccount>(
				memberAccountWhere, memberAccountFields,
				UserAuthSchema.schemaInstance, UserAuthSchema.collectionName, { readPreference: 'primary' },
			)
			accounts = memberAccountResult.result ?? []
		}
		const uuidByUid = new Map(accounts.map(account => [account.uid, account.UUID]))
		// $in 查询不保证返回顺序，按请求中的 UID 取对应的 UUID。
		const memberUuids = requestedUids.map(uid => uuidByUid.get(uid))
		if (!memberUuids.every(uuid => typeof uuid === 'string' && uuid.length > 0)) {
			logging('ERROR', '创建动态分组失败，成员 UID 列表不合法。')
			return { success: false, tooManyUidInOnce: false, message: '创建动态分组失败，成员 UID 列表不合法' }
		}

		const now = new Date().getTime()
		const feedGroupUuid = uuidV4()

		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const feedGroupData: FeedGroup = {
			feedGroupUuid,
			feedGroupName,
			feedGroupCreatorUuid: uuid,
			feedGroupCreatorUid,
			uuidList: memberUuids,
			uidList: requestedUids,
			customCover: '',
			isUpdatedAfterReview: true,
			createDateTime: now,
			editDateTime: now,
		}

		const insertFeedGroupDataResult = await insertData2MongoDB<FeedGroup>(feedGroupData, feedGroupSchemaInstance, feedGroupCollectionName)

		if (!insertFeedGroupDataResult.success) {
			logging('ERROR', '创建动态分组失败，插入数据失败。')
			return { success: false, tooManyUidInOnce: false, message: '创建动态分组失败，插入数据失败' }
		}

		return { success: true, tooManyUidInOnce: false, feedGroupUuid, message: '创建动态分组成功。' }
	} catch (error) {
		logging('ERROR', '创建动态分组时出错：未知原因。', error)
		return { success: false, tooManyUidInOnce: false, message: '创建动态分组时出错：未知原因。' }
	}
}

/**
 * 向一个动态分组中添加新的 UID
 * @param addNewUser2FeedGroupRequest 向一个动态分组中添加新的 UID 的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 更新后的分组资料，包含创建者和成员的公开 UID。
 */
export const addNewUid2FeedGroupService = async (addNewUser2FeedGroupRequest: AddNewUid2FeedGroupRequestDto, uuid: string, token: string): Promise<AddNewUid2FeedGroupResponseDto> => {
	let session: ClientSession | false = false
	try {
		if (!checkAddNewUser2FeedGroupRequest(addNewUser2FeedGroupRequest)) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，参数不合法。')
			return { success: false, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 失败，参数不合法。' }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，非法用户。')
			return { success: false, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 失败，非法用户' }
		}

		const { feedGroupUuid, uidList } = addNewUser2FeedGroupRequest

		if (uidList.length > 50) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，一次性添加的 UID 太多了')
			return { success: false, tooManyUidInOnce: true, isOverload: false, message: '向一个动态分组中添加新的 UID 失败，一次性添加的 UID 太多了' }
		}
		const requestedUids = [...new Set(uidList)]
		let accounts: MemberAccount[] = []
		if (requestedUids.length > 0) {
			const memberAccountWhere: QueryType<MemberAccount> = { uid: { $in: requestedUids } }
			const memberAccountResult = await selectDataFromMongoDB<MemberAccount>(
				memberAccountWhere, memberAccountFields,
				UserAuthSchema.schemaInstance, UserAuthSchema.collectionName, { readPreference: 'primary' },
			)
			accounts = memberAccountResult.result ?? []
		}
		const uuidByUid = new Map(accounts.map(account => [account.uid, account.UUID]))
		const members = new Map(requestedUids.map(uid => [uid, uuidByUid.get(uid)]))
		if ([...members.values()].some(uuid => !uuid)) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，成员 UID 列表不合法。')
			return { success: false, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 失败，成员 UID 列表不合法' }
		}

		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const getFeedGroupSelect: SelectType<FeedGroup> = {
			feedGroupUuid: 1,
			uidList: 1,
			uuidList: 1,
		}
		const feedGroupWhere: QueryType<FeedGroup> = {
			feedGroupUuid,
			feedGroupCreatorUuid: uuid, // 确保修改的是自己创建的动态分组
		}

		session = await createAndStartSession()
		if (!session) {
			return { success: false, message: '添加动态分组成员失败，请稍后再试', tooManyUidInOnce: false, isOverload: false }
		}

		const getFeedGroupDataResult = await selectDataFromMongoDB<FeedGroup>(feedGroupWhere, getFeedGroupSelect, feedGroupSchemaInstance, feedGroupCollectionName, { session })
		const getFeedGroupData = getFeedGroupDataResult.result?.[0]

		if (!getFeedGroupDataResult.success || !getFeedGroupData?.feedGroupUuid) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，更新的动态列表不存在或者不是由当前用户创建')
			return { success: false, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 失败，更新的动态列表不存在或者不是由当前用户创建' }
		}

		// 本次请求的成员排在前面，其余成员保留原顺序。
		for (const [index, uid] of getFeedGroupData.uidList.entries()) {
			if (!members.has(uid)) {
				members.set(uid, getFeedGroupData.uuidList[index])
			}
		}
		if (members.size > 10000) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，动态分组中用户太多了')
			return { success: false, tooManyUidInOnce: false, isOverload: true, message: '向一个动态分组中添加新的 UID 失败，动态分组中用户太多了' }
		}

		const now = new Date().getTime()
		const updateFeedGroupData: UpdateType<FeedGroup> = {
			uidList: [...members.keys()],
			uuidList: [...members.values()],
			editDateTime: now,
		}

		const findOneAndUpdateFeedGroupDataResult = await findOneAndUpdateData4MongoDB<FeedGroup>(feedGroupWhere, updateFeedGroupData, feedGroupSchemaInstance, feedGroupCollectionName, { session, projection: publicFeedGroupFields }, false)
		const feedGroupResult = findOneAndUpdateFeedGroupDataResult.result

		if (!findOneAndUpdateFeedGroupDataResult.success || !feedGroupResult) {
			logging('ERROR', '向一个动态分组中添加新的 UID 失败，更新失败')
			return { success: false, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 失败，更新失败' }
		}

		const sessionToCommit = session
		session = false // 提交函数负责在成功或失败后关闭会话。
		await commitAndEndSession(sessionToCommit)
		return { success: true, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 成功', feedGroupResult }
	} catch (error) {
		logging('ERROR', '向一个动态分组中添加新的 UID 时出错：未知原因。', error)
		return { success: false, tooManyUidInOnce: false, isOverload: false, message: '向一个动态分组中添加新的 UID 时出错：未知原因。' }
	} finally {
		if (session) {
			await abortAndEndSession(session).catch(error => logging('ERROR', '添加动态分组成员后回滚事务失败', error))
		}
	}
}

/**
 * 从一个动态分组中移除 UID
 * @param removeUidFromFeedGroupRequest 从一个动态分组中移除 UID 的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 更新后的分组资料，包含创建者和剩余成员的公开 UID。
 */
export const removeUidFromFeedGroupService = async (removeUidFromFeedGroupRequest: RemoveUidFromFeedGroupRequestDto, uuid: string, token: string): Promise<RemoveUidFromFeedGroupResponseDto> => {
	try {
		if (!checkRemoveUidFromFeedGroupRequest(removeUidFromFeedGroupRequest)) {
			logging('ERROR', '从一个动态分组中移除 UID 失败，参数不合法。')
			return { success: false, tooManyUidInOnce: false, message: '从一个动态分组中移除 UID 失败，参数不合法。' }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '从一个动态分组中移除 UID 失败，非法用户。')
			return { success: false, tooManyUidInOnce: false, message: '从一个动态分组中移除 UID 失败，非法用户' }
		}

		const { feedGroupUuid, uidList } = removeUidFromFeedGroupRequest

		if (uidList.length > 50) {
			logging('ERROR', '从一个动态分组中移除 UID 失败，一次性移除的 UID 太多了')
			return { success: false, tooManyUidInOnce: true, message: '从一个动态分组中移除 UID 失败，一次性移除的 UID 太多了' }
		}
		const requestedUids = [...new Set(uidList)]
		let accounts: MemberAccount[] = []
		if (requestedUids.length > 0) {
			const memberAccountWhere: QueryType<MemberAccount> = { uid: { $in: requestedUids } }
			const memberAccountResult = await selectDataFromMongoDB<MemberAccount>(
				memberAccountWhere, memberAccountFields,
				UserAuthSchema.schemaInstance, UserAuthSchema.collectionName, { readPreference: 'primary' },
			)
			accounts = memberAccountResult.result ?? []
		}
		if (accounts.length !== requestedUids.length || accounts.some(account => !account.UUID)) {
			logging('ERROR', '从一个动态分组中移除 UID 失败，成员 UID 列表不合法。')
			return { success: false, tooManyUidInOnce: false, message: '从一个动态分组中移除 UID 失败，成员 UID 列表不合法' }
		}

		const { collectionName, schemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof schemaInstance>
		const feedGroupWhere: QueryType<FeedGroup> = {
			feedGroupUuid,
			feedGroupCreatorUuid: uuid, // 确保修改的是自己创建的动态分组
		}
		const update = {
			$pull: { uidList: { $in: requestedUids }, uuidList: { $in: accounts.map(account => account.UUID) } },
			$set: { editDateTime: Date.now() },
		}
		const updatedGroup = await findOneAndUpdateData4MongoDB<FeedGroup>(feedGroupWhere, update, schemaInstance, collectionName, { projection: publicFeedGroupFields }, false)
		if (!updatedGroup.success || !updatedGroup.result) {
			logging('ERROR', '从一个动态分组中移除 UID 失败，更新的动态列表不存在或者不是由当前用户创建')
			return { success: false, tooManyUidInOnce: false, message: '从一个动态分组中移除 UID 失败，更新的动态列表不存在或者不是由当前用户创建' }
		}

		return { success: true, tooManyUidInOnce: false, message: '从一个动态分组中移除 UID 成功', feedGroupResult: updatedGroup.result }
	} catch (error) {
		logging('ERROR', '从一个动态分组中移除 UID 时出错：未知原因。', error)
		return { success: false, tooManyUidInOnce: false, message: '从一个动态分组中移除 UID 时出错：未知原因。' }
	}
}

/**
 * 删除动态分组
 * @param deleteFeedGroupRequest 删除动态分组的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 删除动态分组的请求响应
 */
export const deleteFeedGroupService = async (deleteFeedGroupRequest: DeleteFeedGroupRequestDto, uuid: string, token: string): Promise<DeleteFeedGroupResponseDto> => {
	try {
		if (!checkDeleteFeedGroupRequest(deleteFeedGroupRequest)) {
			logging('ERROR', '删除动态分组失败，参数不合法')
			return { success: false, message: '删除动态分组失败，参数不合法' }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '删除动态分组失败，非法用户')
			return { success: false, message: '删除动态分组失败，非法用户' }
		}

		const { feedGroupUuid } = deleteFeedGroupRequest
		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const deleteFeedGroupWhere: QueryType<FeedGroup> = {
			feedGroupUuid,
			feedGroupCreatorUuid: uuid, // 确保删除的是自己创建的动态分组
		}

		const deleteFeedGroupResult = await deleteOneDataFromMongoDB<FeedGroup>(deleteFeedGroupWhere, feedGroupSchemaInstance, feedGroupCollectionName)

		if (!deleteFeedGroupResult.success) {
			logging('ERROR', '删除动态分组失败，删除失败')
			return { success: false, message: '删除动态分组失败，删除失败' }
		}

		return { success: true, message: '删除动态分组成功' }
	} catch (error) {
		logging('ERROR', '删除动态分组时出错：未知原因', error)
		return { success: false, message: '删除动态分组时出错：未知原因' }
	}
}

/**
 * 获取用于上传动态分组封面图的预签名 URL
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns GetFeedGroupCoverUploadSignedUrlResponseDto 获取用于上传动态分组封面图的预签名 URL 的请求响应
 */
export const getFeedGroupCoverUploadSignedUrlService = async (uuid: string, token: string): Promise<GetFeedGroupCoverUploadSignedUrlResponseDto> => {
	try {
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '获取用于上传动态分组封面图的预签名 URL 失败，用户校验未通过')
			return { success: false, message: '获取用于上传动态分组封面图的预签名 URL 失败，用户校验未通过' }
		}
		const now = new Date().getTime()
		const fileName = `feed-group-cover-${generateSecureRandomString(32)}-${now}`
		try {
			const signedUrl = await createCloudflareImageUploadSignedUrl(fileName, 660)
			if (signedUrl) {
				return { success: true, message: '获取用于上传动态分组封面图的预签名 URL 成功', result: { fileName, signedUrl } }
			}
		} catch (error) {
			logging('ERROR', '获取用于上传动态分组封面图的预签名 URL 失败，请求失败', error)
			return { success: false, message: '获取用于上传动态分组封面图的预签名 URL 失败，请求失败' }
		}
	} catch (error) {
		logging('ERROR', '获取用于上传动态分组封面图的预签名 URL 时出错：', error)
		return { success: false, message: '获取用于上传动态分组封面图的预签名 URL 时出错，未知原因' }
	}
}

const feedGroupCoverStrategies = {
	defaultCover: (): UpdateFeedGroupCoverResponseDto => ({ success: true }),

	async uploadedCover(coverImageId: string): Promise<UpdateFeedGroupCoverResponseDto> {
		if (!/^feed-group-cover-[A-Za-z0-9]{32}-\d+$/.test(coverImageId)) {
			return { success: false, message: '请使用本站分组封面上传接口返回的图片 ID' }
		}
		// 签发上传地址时图片还是草稿，保存前向本站的 Cloudflare 账号确认上传已完成。
		const imagesApi = process.env.CF_IMAGES_ENDPOINT_URL?.match(/^(https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[a-z0-9]+\/images)\/v2\/direct_upload\/?$/i)?.[1]
		const imagesToken = process.env.CF_IMAGES_TOKEN
		if (!imagesApi || !imagesToken) {
			throw new Error('分组封面校验缺少 Cloudflare Images 账号配置')
		}
		const response = await fetch(`${imagesApi}/v1/${coverImageId}`, {
			headers: { Authorization: `Bearer ${imagesToken}` },
			redirect: 'error',
		})
		if (response.status === 404) {
			return { success: false, message: '未找到已上传的分组封面' }
		}
		if (!response.ok) {
			throw new Error(`查询分组封面上传状态失败（HTTP ${response.status}）`)
		}
		const { success, result } = await response.json()
		if (success !== true || result?.id !== coverImageId || result.draft || result.requireSignedURLs !== false
			|| typeof result.uploaded !== 'string' || !result.uploaded) {
			return { success: false, message: '分组封面尚未完成上传或无法公开使用' }
		}
		return { success: true }
	},
}

/**
 * 更新自己创建的动态分组的封面，传空字符串恢复默认封面
 * @param request 分组 UUID 和官方上传完成的封面图片 ID
 * @param uuid 当前用户的 UUID
 * @param token 登录凭据
 * @returns 封面修改结果
 */
export const updateFeedGroupCoverService = async (request: UpdateFeedGroupCoverRequestDto, uuid: string, token: string): Promise<UpdateFeedGroupCoverResponseDto> => {
	try {
		const { feedGroupUuid, coverImageId } = request ?? {}
		if (typeof feedGroupUuid !== 'string' || !feedGroupUuid || typeof coverImageId !== 'string') {
			return { success: false, message: '请提供分组 UUID 和封面图片 ID，恢复默认封面请传空字符串' }
		}
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			return { success: false, message: '更换动态分组封面失败，用户校验未通过' }
		}
		const strategy = coverImageId === '' ? feedGroupCoverStrategies.defaultCover : feedGroupCoverStrategies.uploadedCover
		const validation = await strategy(coverImageId)
		if (!validation.success) {
			return validation
		}

		const { schemaInstance, collectionName } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof schemaInstance>
		const where: QueryType<FeedGroup> = { feedGroupUuid, feedGroupCreatorUuid: uuid }
		const update: UpdateType<FeedGroup> = { customCover: coverImageId, isUpdatedAfterReview: true, editDateTime: Date.now() }
		const updated = await findOneAndUpdateData4MongoDB<FeedGroup>(where, update, schemaInstance, collectionName, { projection: { _id: 1 } }, false)
		if (!updated.success || !updated.result) {
			return { success: false, message: '分组不存在或不属于当前用户' }
		}
		return { success: true, message: '更新动态分组封面成功' }
	} catch (error) {
		logging('ERROR', '更新动态分组封面失败', error)
		return { success: false, message: '更新动态分组封面失败' }
	}
}

/**
 * 更新已有动态分组的名称
 *
 * @param createOrEditFeedGroupInfoRequest 更新动态分组信息的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 更新后的分组资料，包含创建者和成员的公开 UID。分组不存在或不属于当前用户时返回失败。
 */
export const createOrEditFeedGroupInfoService = async (createOrEditFeedGroupInfoRequest: CreateOrEditFeedGroupInfoRequestDto, uuid: string, token: string): Promise<CreateOrEditFeedGroupInfoResponseDto> => {
	try {
		if (!checkCreateOrEditFeedGroupInfoRequest(createOrEditFeedGroupInfoRequest)) {
			logging('ERROR', '创建或更新动态分组信息失败，参数不合法')
			return { success: false, message: '创建或更新动态分组信息失败，参数不合法' }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '创建或更新动态分组信息失败，非法用户')
			return { success: false, message: '创建或更新动态分组信息失败，非法用户' }
		}

		const { feedGroupUuid, feedGroupName } = createOrEditFeedGroupInfoRequest
		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const now = new Date().getTime()

		const updateFeedGroupWhere: QueryType<FeedGroup> = {
			feedGroupUuid,
			feedGroupCreatorUuid: uuid, // 确保修改的是自己创建的动态分组
		}
		const updateFeedGroupData: UpdateType<FeedGroup> = {
			feedGroupName,
			isUpdatedAfterReview: true,
			editDateTime: now,
		}

		const findOneAndUpdateFeedGroupDataResult = await findOneAndUpdateData4MongoDB<FeedGroup>(updateFeedGroupWhere, updateFeedGroupData, feedGroupSchemaInstance, feedGroupCollectionName, { projection: publicFeedGroupFields }, false)

		if (!findOneAndUpdateFeedGroupDataResult.success || !findOneAndUpdateFeedGroupDataResult.result) {
			logging('ERROR', '创建或更新动态分组信息失败，更新失败')
			return { success: false, message: '创建或更新动态分组信息失败，更新失败' }
		}

		return { success: true, message: '创建或更新动态分组信息成功', feedGroupResult: findOneAndUpdateFeedGroupDataResult.result }
	} catch (error) {
		logging('ERROR', '创建或更新动态分组信息时出错：未知原因', error)
		return { success: false, message: '创建或更新动态分组信息时出错：未知原因' }
	}
}

/**
 * // WARN: 仅限管理员
 * 管理员通过动态分组信息更新审核
 * @param administratorApproveFeedGroupInfoChangeRequest 管理员通过动态分组信息更新审核的请求载荷
 * @param administratorUuid 管理员的 UUID
 * @param administratorToken 管理员的 token
 * @returns 管理员通过动态分组信息更新审核的请求响应
 */
export const administratorApproveFeedGroupInfoChangeService = async (administratorApproveFeedGroupInfoChangeRequest: AdministratorApproveFeedGroupInfoChangeRequestDto, administratorUuid: string, administratorToken: string): Promise<AdministratorApproveFeedGroupInfoChangeResponseDto> => {
	try {
		if (!checkAdministratorApproveFeedGroupInfoChangeRequest(administratorApproveFeedGroupInfoChangeRequest)) {
			logging('ERROR', '管理员通过动态分组信息更新审核失败，参数不合法')
			return { success: false, message: '管理员通过动态分组信息更新审核失败，参数不合法' }
		}

		if (!(await checkUserTokenByUuidService(administratorUuid, administratorToken)).success) {
			logging('ERROR', '管理员通过动态分组信息更新审核失败，非法用户')
			return { success: false, message: '管理员通过动态分组信息更新审核失败，非法用户' }
		}

		const { feedGroupUuid } = administratorApproveFeedGroupInfoChangeRequest
		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const now = new Date().getTime()

		const updateFeedGroupWhere: QueryType<FeedGroup> = {
			feedGroupUuid,
		}
		const updateFeedGroupData: UpdateType<FeedGroup> = {
			isUpdatedAfterReview: false,
			editDateTime: now,
		}

		const findOneAndUpdateFeedGroupDataResult = await findOneAndUpdateData4MongoDB<FeedGroup>(updateFeedGroupWhere, updateFeedGroupData, feedGroupSchemaInstance, feedGroupCollectionName, undefined, false)

		if (!findOneAndUpdateFeedGroupDataResult.success || !findOneAndUpdateFeedGroupDataResult.result) {
			logging('ERROR', '管理员通过动态分组信息更新审核失败，更新失败')
			return { success: false, message: '管理员通过动态分组信息更新审核失败，更新失败' }
		}

		return { success: false, message: '管理员通过动态分组信息更新审核成功' }
	} catch (error) {
		logging('ERROR', '管理员通过动态分组信息更新审核时出错：', error)
		return { success: false, message: '管理员通过动态分组信息更新审核时出错，未知原因' }
	}
}

/**
 * // WARN: 仅限管理员
 * 管理员删除动态分组
 * @param administratorDeleteFeedGroupRequest 管理员删除动态分组的请求载荷
 * @param administratorUuid 管理员的 UUID
 * @param administratorToken 管理员的 token
 * @returns 管理员删除动态分组的请求响应
 */
export const administratorDeleteFeedGroupService = async (administratorDeleteFeedGroupRequest: AdministratorDeleteFeedGroupRequestDto, administratorUuid: string, administratorToken: string): Promise<AdministratorDeleteFeedGroupResponseDto> => {
	try {
		if (!checkAdministratorDeleteFeedGroupRequest(administratorDeleteFeedGroupRequest)) {
			logging('ERROR', '管理员删除动态分组失败，参数不合法')
			return { success: false, message: '管理员删除动态分组失败，参数不合法' }
		}

		if (!(await checkUserTokenByUuidService(administratorUuid, administratorToken)).success) {
			logging('ERROR', '管理员删除动态分组失败，非法用户')
			return { success: false, message: '管理员删除动态分组失败，非法用户' }
		}

		const { feedGroupUuid } = administratorDeleteFeedGroupRequest
		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const deleteFeedGroupWhere: QueryType<FeedGroup> = {
			feedGroupUuid,
		}

		const administratorDeleteFeedGroupResult = await deleteOneDataFromMongoDB<FeedGroup>(deleteFeedGroupWhere, feedGroupSchemaInstance, feedGroupCollectionName)

		if (!administratorDeleteFeedGroupResult.success) {
			logging('ERROR', '管理员删除动态分组失败，更新失败')
			return { success: false, message: '管理员删除动态分组失败，更新失败' }
		}

		return { success: false, message: '管理员通过动态分组信息更新审核成功' }
	} catch (error) {
		logging('ERROR', '管理员删除动态分组时出错：', error)
		return { success: false, message: '管理员删除动态分组时出错，未知原因' }
	}
}

/**
 * 获取动态分组
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 获取动态分组的请求响应
 */
export const getFeedGroupListService = async (uuid: string, token: string): Promise<GetFeedGroupListResponseDto> => {
	try {
		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '获取动态分组失败，非法用户')
			return { success: false, message: '获取动态分组失败，非法用户' }
		}

		const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
		type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

		const getFeedGroupWhere: QueryType<FeedGroup> = {
			feedGroupCreatorUuid: uuid,
		}

		const getFeedGroupResult = await selectDataFromMongoDB<FeedGroup>(getFeedGroupWhere, publicFeedGroupFields, feedGroupSchemaInstance, feedGroupCollectionName)

		if (!getFeedGroupResult.success || !getFeedGroupResult.result) {
			logging('ERROR', '获取动态分组失败，查询失败')
			return { success: false, message: '获取动态分组失败，查询失败' }
		}

		return { success: true, message: '获取动态分组成功', result: getFeedGroupResult.result }
	} catch (error) {
		logging('ERROR', '获取动态分组时出错：', error)
		return { success: false, message: '获取动态分组时出错，未知原因' }
	}
}

/**
 * 获取动态内容
 * @param getFeedContentRequest 获取动态内容的请求载荷
 * @param uuid 用户的 UUID
 * @param token 用户的 token
 * @returns 获取动态内容的请求响应
 */
export const getFeedContentService = async (getFeedContentRequest: GetFeedContentRequestDto, uuid: string, token: string): Promise<GetFeedContentResponseDto> => {
	try {
		if (!checkGetFeedContentRequest(getFeedContentRequest)) {
			logging('ERROR', '获取动态内容失败，参数不合法')
			return { success: false, message: '获取动态内容失败，参数不合法', isLonely: false }
		}

		if (!(await checkUserTokenByUuidService(uuid, token)).success) {
			logging('ERROR', '获取动态内容失败，非法用户')
			return { success: false, message: '获取动态内容失败，非法用户', isLonely: false }
		}

		const { feedGroupUuid, pagination } = getFeedContentRequest

		const uuidList = []
		if (feedGroupUuid) {
			const { collectionName: feedGroupCollectionName, schemaInstance: feedGroupSchemaInstance } = FeedGroupSchema
			type FeedGroup = InferSchemaType<typeof feedGroupSchemaInstance>

			const getFeedGroupUuidListWhere: QueryType<FeedGroup> = {
				feedGroupUuid,
				feedGroupCreatorUuid: uuid,
			}

			const getFeedGroupUuidListSelect: SelectType<FeedGroup> = {
				uuidList: 1, // 动态分组中的用户
			}

			const getFeedGroupUserListResult = await selectDataFromMongoDB<FeedGroup>(getFeedGroupUuidListWhere, getFeedGroupUuidListSelect, feedGroupSchemaInstance, feedGroupCollectionName)
			const uuidListResult = getFeedGroupUserListResult.result?.[0]?.uuidList

			if (!getFeedGroupUserListResult.success || !Array.isArray(uuidListResult)) {
				logging('ERROR', '获取动态内容失败，查询动态分组中的用户失败')
				return { success: false, message: '获取动态内容失败，查询动态分组中的用户失败', isLonely: { noUserInFeedGroup: true } }
			}

			if (uuidListResult.length <= 0) {
				logging('WARN', '你选择动态分组中没有用户')
				return { success: true, message: '你选择动态分组中没有用户', isLonely: { noUserInFeedGroup: true }, result: { count: 0, content: [] } }
			}

			uuidList.push(...uuidListResult)
		} else {
			const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema
			type Following = InferSchemaType<typeof followingSchemaInstance>

			const getFollowingUuidListWhere: QueryType<Following> = {
				followerUuid: uuid,
			}

			const getFollowingUuidListSelect: SelectType<Following> = {
				followingUuid: 1,
			}

			const getFollowingUserListResult = await selectDataFromMongoDB<Following>(getFollowingUuidListWhere, getFollowingUuidListSelect, followingSchemaInstance, followingCollectionName)
			const uuidListResult = getFollowingUserListResult.result?.map(followingResult => followingResult.followingUuid)

			if (!getFollowingUserListResult.success || !Array.isArray(uuidListResult)) {
				logging('ERROR', '获取动态内容失败，查询用户关注的用户失败')
				return { success: false, message: '获取动态内容失败，查询用户关注的用户失败', isLonely: { noFollowing: true } }
			}

			if (uuidListResult.length <= 0) {
				logging('WARN', '你没有关注任何用户')
				return { success: true, message: '你没有关注任何用户', isLonely: { noFollowing: true }, result: { count: 0, content: [] } }
			}

			uuidList.push(...uuidListResult)
		}

		// 根据 uuid 匹配视频的基础 pipeline
		const feedContentMatchPipeline: PipelineStage[] = [
			{
				$match: {
					uploaderUUID: { $in: uuidList },
					pendingReview: false,
				},
			},
		]

		// 获取动态视频总数的 pipeline
		const countFeedContentBasePipeline: PipelineStage[] = [
			{
				$count: 'totalCount', // 统计总文档数
			},
		]

		let skip = 0
		let pageSize = undefined
		if (pagination && pagination.page > 0 && pagination.pageSize > 0) {
			skip = (pagination.page - 1) * pagination.pageSize
			pageSize = pagination.pageSize
		}

		// 匹配视频信息的 pipeline
		const getFeedContentBasePipeline: PipelineStage[] = [
			{
				$lookup: {
					from: 'user-infos',
					localField: 'uploaderUUID',
					foreignField: 'UUID',
					as: 'uploader_info',
				},
			},
			{ $skip: skip }, // 跳过指定数量的文档
			{ $limit: pageSize }, // 限制返回的文档数量
			{
				$unwind: '$uploader_info',
			},
			{
				$sort: {
					uploadDate: -1, // 按 uploadDate 降序排序
				},
			},
			{
				$project: {
					videoId: 1,
					title: 1,
					image: 1,
					uploadDate: 1,
					watchedCount: 1,
					uploaderId: 1, // 上传者 UID
					duration: 1,
					description: 1,
					editDateTime: 1,
					uploader: '$uploader_info.username', // 上传者的名字
					uploaderNickname: '$uploader_info.userNickname', // 上传者的昵称
				},
			},
		]

		const countFeedContentPipeline = feedContentMatchPipeline.concat(countFeedContentBasePipeline)
		const getFeedContentPipeline = feedContentMatchPipeline.concat(getFeedContentBasePipeline)

		const { collectionName: videoCollectionName, schemaInstance: videoSchemaInstance } = VideoSchema
		type ThumbVideo = InferSchemaType<typeof videoSchemaInstance>

		const feedContentCountPromise = selectDataByAggregateFromMongoDB(videoSchemaInstance, videoCollectionName, countFeedContentPipeline)
		const feedContentDataPromise = selectDataByAggregateFromMongoDB<ThumbVideo>(videoSchemaInstance, videoCollectionName, getFeedContentPipeline)

		const [feedContentCountResult, feedContentDataResult] = await Promise.all([feedContentCountPromise, feedContentDataPromise])
		const count = feedContentCountResult.result?.[0]?.totalCount ?? 0
		const content = feedContentDataResult.result

		if (!feedContentCountResult.success || !feedContentDataResult.success
			|| typeof count !== 'number' || count < 0
			|| !Array.isArray(content)
		) {
			logging('ERROR', '获取动态内容失败，查询视频数据失败')
			return { success: false, message: '获取动态内容失败，查询视频数据失败', isLonely: false }
		}

		return {
			success: true,
			message: count > 0 ? '获取动态内容成功' : '获取动态内容成功，长度为零',
			isLonely: false,
			result: {
				count,
				content,
			},
		}
	} catch (error) {
		logging('ERROR', '获取动态内容时出错：', error)
		return { success: false, message: '获取动态内容时出错，未知原因', isLonely: false }
	}
}

/**
 * 获取用户关注数和粉丝数
 * @param getFollowStatsRequest 获取用户关注数和粉丝数的请求载荷
 * @param uuid 查看者的 UUID（可选）
 * @param token 查看者的 token（可选）
 * @returns 获取用户关注数和粉丝数的请求响应
 */
export const getFollowStatsService = async (getFollowStatsRequest: GetFollowStatsRequestDto, _uuid: string | undefined, _token: string | undefined): Promise<GetFollowStatsResponseDto> => {
	try {
		if (!checkGetFollowStatsRequest(getFollowStatsRequest)) {
			logging('ERROR', '获取关注统计失败：参数不合法')
			return { success: false, message: '获取关注统计失败：参数不合法' }
		}

		const { targetUid } = getFollowStatsRequest
		const targetUuid = await getUserUuid(targetUid)
		if (!targetUuid) {
			logging('ERROR', '获取关注统计失败：目标用户不存在')
			return { success: false, message: '获取关注统计失败：目标用户不存在' }
		}

		const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema

		// 获取关注数（目标用户关注了多少人）
		const followingCountPipeline: PipelineStage[] = [
			{
				$match: {
					followerUuid: targetUuid,
				},
			},
		]

		// 获取粉丝数（有多少人关注了目标用户）
		const followerCountPipeline: PipelineStage[] = [
			{
				$match: {
					followingUuid: targetUuid,
				},
			},
		]

		const countStep = {
			$count: 'totalCount', // 统计总文档数
		}
		followingCountPipeline.push(countStep)
		followerCountPipeline.push(countStep)

		try {
			const followingCountResult = await selectDataByAggregateFromMongoDB(followingSchemaInstance, followingCollectionName, followingCountPipeline)
			const followerCountResult = await selectDataByAggregateFromMongoDB(followingSchemaInstance, followingCollectionName, followerCountPipeline)
			if (!followingCountResult.success || !followerCountResult.success) {
				logging('ERROR', '获取关注统计失败，查询数据失败')
				return { success: false, message: '获取关注统计失败，查询数据失败' }
			}

			return { success: true, message: '获取关注统计成功', followingCount: followingCountResult.result?.[0]?.totalCount ?? 0, followerCount: followerCountResult.result?.[0]?.totalCount ?? 0 }
		} catch (error) {
			logging('ERROR', '获取关注统计失败，查询数据时出错：', error)
			return { success: false, message: '获取关注统计失败，查询数据时出错' }
		}
	} catch (error) {
		logging('ERROR', '获取关注统计失败：未知错误', error)
		return { success: false, message: '获取关注统计失败：未知错误' }
	}
}

/**
 * 获取用户关注列表
 * @param getFollowingListRequest 获取用户关注列表的请求载荷
 * @param uuid 查看者的 UUID（可选）
 * @param token 查看者的 token（可选）
 * @returns 获取用户关注列表的请求响应
 */
export const getFollowingListService = async (getFollowingListRequest: GetFollowListRequestDto, uuid: string | undefined, token: string | undefined): Promise<GetFollowListResponseDto> => {
	try {
		if (!checkGetFollowListRequest(getFollowingListRequest)) {
			logging('ERROR', '获取关注列表失败：参数不合法')
			return { success: false, message: '获取关注列表失败：参数不合法' }
		}

		let pageSize = undefined
		let skip = 0
		if (getFollowingListRequest.pagination && getFollowingListRequest.pagination.page > 0 && getFollowingListRequest.pagination.pageSize > 0) {
			skip = (getFollowingListRequest.pagination.page - 1) * getFollowingListRequest.pagination.pageSize
			pageSize = getFollowingListRequest.pagination.pageSize
		}

		const targetUuid = await getUserUuid(getFollowingListRequest.targetUid)
		if (!targetUuid) {
			logging('ERROR', '获取关注列表失败：目标用户不存在')
			return { success: false, message: '获取关注列表失败：目标用户不存在' }
		}

		const canView = await checkFeedPrivacyPermission(targetUuid, uuid, token, 'follow')
		if (!canView) {
			logging('ERROR', '获取关注列表失败：没有权限查看')
			return { success: false, message: '获取关注列表失败：没有权限查看该用户的关注列表' }
		}

		const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema
		const followingCountPipeline: PipelineStage[] = [
			{
				$match: {
					followerUuid: targetUuid,
				},
			},
		]

		const followingListPipeline: PipelineStage[] = [
			{
				$match: {
					followerUuid: targetUuid,
				},
			},
			{
				$lookup: {
					from: 'user-infos',
					localField: 'followingUuid',
					foreignField: 'UUID',
					as: 'user_info_data',
				},
			},
			{
				$unwind: {
					path: '$user_info_data',
					preserveNullAndEmptyArrays: true,
				},
			},
			{ $sort: { followingCreateTime: -1 } },
			{ $skip: skip }, // 跳过指定数量的文档
			{ $limit: pageSize }, // 限制返回的文档数量
		]

		const countStep = {
			$count: 'totalCount', // 统计总文档数
		}
		followingCountPipeline.push(countStep)

		const projectStep = {
			$project: {
				uid: '$user_info_data.uid',
				username: '$user_info_data.username',
				userNickname: '$user_info_data.userNickname',
				avatar: '$user_info_data.avatar',
				followingCreateTime: '$followingCreateTime',
			},
		}
		followingListPipeline.push(projectStep)

		try {
			const followingCountResult = await selectDataByAggregateFromMongoDB(followingSchemaInstance, followingCollectionName, followingCountPipeline)
			const followingListResult = await selectDataByAggregateFromMongoDB(followingSchemaInstance, followingCollectionName, followingListPipeline)
			if (!followingCountResult.success || !followingListResult.success) {
				logging('ERROR', '获取关注列表失败：查询数据失败')
				return { success: false, message: '获取关注列表失败：查询数据失败' }
			}

			return { success: true, message: '获取关注列表成功', totalCount: followingCountResult.result?.[0]?.totalCount ?? 0, result: followingListResult.result }
		} catch (error) {
			logging('ERROR', '获取关注列表失败：查询数据时出错：', error)
			return { success: false, message: '获取关注列表失败：查询数据时出错' }
		}
	} catch (error) {
		logging('ERROR', '获取关注列表失败：未知错误', error)
		return { success: false, message: '获取关注列表失败：未知错误' }
	}
}

/**
 * 获取用户粉丝列表
 * @param getFollowerListRequest 获取用户粉丝列表的请求载荷
 * @param uuid 查看者的 UUID（可选）
 * @param token 查看者的 token（可选）
 * @returns 获取用户粉丝列表的请求响应
 */
export const getFollowerListService = async (getFollowerListRequest: GetFollowListRequestDto, uuid: string | undefined, token: string | undefined): Promise<GetFollowListResponseDto> => {
	try {
		if (!checkGetFollowListRequest(getFollowerListRequest)) {
			logging('ERROR', '获取粉丝列表失败：参数不合法')
			return { success: false, message: '获取粉丝列表失败：参数不合法' }
		}

		let pageSize = undefined
		let skip = 0
		if (getFollowerListRequest.pagination && getFollowerListRequest.pagination.page > 0 && getFollowerListRequest.pagination.pageSize > 0) {
			skip = (getFollowerListRequest.pagination.page - 1) * getFollowerListRequest.pagination.pageSize
			pageSize = getFollowerListRequest.pagination.pageSize
		}

		const targetUuid = await getUserUuid(getFollowerListRequest.targetUid)
		if (!targetUuid) {
			logging('ERROR', '获取关注列表失败：目标用户不存在')
			return { success: false, message: '获取关注列表失败：目标用户不存在' }
		}

		const canView = await checkFeedPrivacyPermission(targetUuid, uuid, token, 'fans')
		if (!canView) {
			logging('ERROR', '获取粉丝列表失败：没有权限查看')
			return { success: false, message: '获取粉丝列表失败：没有权限查看该用户的粉丝列表' }
		}

		const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema

		const followerCountPipeline: PipelineStage[] = [
			{
				$match: {
					followingUuid: targetUuid,
				},
			},
		]

		const followerListPipeline: PipelineStage[] = [
			{
				$match: {
					followingUuid: targetUuid,
				},
			},
			{
				$lookup: {
					from: 'user-infos',
					localField: 'followerUuid',
					foreignField: 'UUID',
					as: 'user_info_data',
				},
			},
			{
				$unwind: {
					path: '$user_info_data',
					preserveNullAndEmptyArrays: true,
				},
			},
			{ $sort: { followingCreateTime: -1 } },
			{ $skip: skip }, // 跳过指定数量的文档
			{ $limit: pageSize }, // 限制返回的文档数量
		]

		const countStep = {
			$count: 'totalCount', // 统计总文档数
		}
		followerCountPipeline.push(countStep)

		const projectStep = {
			$project: {
				uid: '$user_info_data.uid',
				username: '$user_info_data.username',
				userNickname: '$user_info_data.userNickname',
				avatar: '$user_info_data.avatar',
				followingCreateTime: '$followingCreateTime',
			},
		}
		followerListPipeline.push(projectStep)

		try {
			const followerCountResult = await selectDataByAggregateFromMongoDB(followingSchemaInstance, followingCollectionName, followerCountPipeline)
			const followerListResult = await selectDataByAggregateFromMongoDB(followingSchemaInstance, followingCollectionName, followerListPipeline)
			if (!followerCountResult.success || !followerListResult.success) {
				logging('ERROR', '获取粉丝列表失败：查询数据失败')
				return { success: false, message: '获取粉丝列表失败：查询数据失败' }
			}

			return { success: true, message: '获取粉丝列表成功', totalCount: followerCountResult.result?.[0]?.totalCount ?? 0, result: followerListResult.result }
		} catch (error) {
			logging('ERROR', '获取粉丝列表失败：查询数据时出错：', error)
			return { success: false, message: '获取粉丝列表失败：查询数据时出错' }
		}
	} catch (error) {
		logging('ERROR', '获取粉丝列表失败：未知错误', error)
		return { success: false, message: '获取粉丝列表失败：未知错误' }
	}
}


/**
 * 校验用户关注一个创作者的请求载荷
 * @param followingUploaderRequest 用户关注一个创作者的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkFollowingUploaderRequest = (followingUploaderRequest: FollowingUploaderRequestDto): boolean => {
	return (followingUploaderRequest.followingUid !== undefined && followingUploaderRequest.followingUid !== null && followingUploaderRequest.followingUid > 0)
}

/**
 * 校验用户取消关注一个创作者的请求载荷
 * @param followingUploaderRequest 用户取消关注一个创作者的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkUnfollowingUploaderRequest = (unfollowingUploaderRequest: UnfollowingUploaderRequestDto): boolean => {
	return (unfollowingUploaderRequest.unfollowingUid !== undefined && unfollowingUploaderRequest.unfollowingUid !== null && unfollowingUploaderRequest.unfollowingUid > 0)
}

/**
 * 校验创建动态分组的请求载荷
 * @param createFeedGroupRequest 创建动态分组的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkCreateFeedGroupRequest = (createFeedGroupRequest: CreateFeedGroupRequestDto): boolean => {
	return (
		typeof createFeedGroupRequest.feedGroupName === 'string' && !!createFeedGroupRequest.feedGroupName
		&& (createFeedGroupRequest.withUidList === undefined || (Array.isArray(createFeedGroupRequest.withUidList)
			&& createFeedGroupRequest.withUidList.every(uid => Number.isSafeInteger(uid) && uid > 0)))
	)
}

/**
 * 校验向一个动态分组中添加新的 UID 的请求载荷
 * @param addNewUser2FeedGroupRequest 向一个动态分组中添加新的 UID 的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkAddNewUser2FeedGroupRequest = (addNewUser2FeedGroupRequest: AddNewUid2FeedGroupRequestDto): boolean => {
	return (
		typeof addNewUser2FeedGroupRequest.feedGroupUuid === 'string' && !!addNewUser2FeedGroupRequest.feedGroupUuid
		&& Array.isArray(addNewUser2FeedGroupRequest.uidList) && addNewUser2FeedGroupRequest.uidList.every(uid => Number.isSafeInteger(uid) && uid > 0)
	)
}

/**
 * 校验从一个动态分组中移除 UID 的请求载荷
 * @param removeUidFromFeedGroupRequest 从一个动态分组中移除 UID 的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkRemoveUidFromFeedGroupRequest = (removeUidFromFeedGroupRequest: RemoveUidFromFeedGroupRequestDto): boolean => {
	return (
		typeof removeUidFromFeedGroupRequest.feedGroupUuid === 'string' && !!removeUidFromFeedGroupRequest.feedGroupUuid
		&& Array.isArray(removeUidFromFeedGroupRequest.uidList) && removeUidFromFeedGroupRequest.uidList.every(uid => Number.isSafeInteger(uid) && uid > 0)
	)
}

/**
 * 校验删除动态分组的请求载荷
 * @param deleteFeedGroupRequest 删除动态分组的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkDeleteFeedGroupRequest = (deleteFeedGroupRequest: DeleteFeedGroupRequestDto): boolean => {
	return (!!deleteFeedGroupRequest.feedGroupUuid)
}

/**
 * 校验创建或更新动态分组信息的请求载荷
 * @param createOrEditFeedGroupInfoRequest 创建或更新动态分组信息的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkCreateOrEditFeedGroupInfoRequest = (createOrEditFeedGroupInfoRequest: CreateOrEditFeedGroupInfoRequestDto): boolean => {
	const { feedGroupUuid, feedGroupName } = createOrEditFeedGroupInfoRequest
	return typeof feedGroupUuid === 'string' && !!feedGroupUuid
		&& typeof feedGroupName === 'string' && !!feedGroupName
}

/**
 * 校验管理员通过动态分组信息更新审核的请求载荷
 * @param administratorApproveFeedGroupInfoChangeRequest 管理员通过动态分组信息更新审核的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkAdministratorApproveFeedGroupInfoChangeRequest = (administratorApproveFeedGroupInfoChangeRequest: AdministratorApproveFeedGroupInfoChangeRequestDto): boolean => {
	return typeof administratorApproveFeedGroupInfoChangeRequest.feedGroupUuid === 'string' && !!administratorApproveFeedGroupInfoChangeRequest.feedGroupUuid
}

/**
 * 校验管理员通过动态分组信息更新审核的请求载荷
 * @param administratorDeleteFeedGroupRequest 管理员通过动态分组信息更新审核的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkAdministratorDeleteFeedGroupRequest = (administratorDeleteFeedGroupRequest: AdministratorDeleteFeedGroupRequestDto): boolean => {
	return (!!administratorDeleteFeedGroupRequest.feedGroupUuid)
}

/**
 * 校验获取动态内容的请求载荷
 * @param getFeedContentRequest 获取动态内容的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkGetFeedContentRequest = (getFeedContentRequest: GetFeedContentRequestDto): boolean => {
	return (
		(getFeedContentRequest.feedGroupUuid === undefined || typeof getFeedContentRequest.feedGroupUuid === 'string')
		&& !!getFeedContentRequest.pagination
		&& getFeedContentRequest.pagination.page >= 0 && getFeedContentRequest.pagination.pageSize > 0 && getFeedContentRequest.pagination.pageSize <= 200
	)
}

/**
 * 校验获取用户关注数和粉丝数的请求载荷
 * @param getFollowStatsRequest 获取用户关注数和粉丝数的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkGetFollowStatsRequest = (getFollowStatsRequest: GetFollowStatsRequestDto): boolean => {
	return (
		getFollowStatsRequest.targetUid !== undefined &&
		getFollowStatsRequest.targetUid !== null &&
		getFollowStatsRequest.targetUid > 0
	)
}

/**
 * 校验获取用户关注或粉丝列表的请求载荷
 * @param getFollowListRequest 获取用户关注列表的请求载荷
 * @returns 合法返回 true, 不合法返回 false
 */
const checkGetFollowListRequest = (getFollowListRequest: GetFollowListRequestDto): boolean => {
	return (
		getFollowListRequest.targetUid !== undefined &&
		getFollowListRequest.targetUid !== null &&
		getFollowListRequest.targetUid > 0 &&
		!!getFollowListRequest.pagination &&
		getFollowListRequest.pagination.page > 0 &&
		getFollowListRequest.pagination.pageSize > 0
	)
}

/**
 * 检查用户隐私权限
 * @param targetUuid 目标用户的 UUID
 * @param uuid 查看者的 UUID（可选）
 * @param token 查看者的登录凭据（可选）
 * @param list 关注列表（follow）或粉丝列表（fans）
 * @returns 可以查看返回 true，否则返回 false
 */
const checkFeedPrivacyPermission = async (targetUuid: string, uuid: string | undefined, token: string | undefined, list: 'follow' | 'fans'): Promise<boolean> => {
	try {
		const viewerUuid = uuid && token && (await checkUserTokenByUuidService(uuid, token)).success ? uuid : undefined
		// 只有验证过的查看者才能使用本人或关注者可见的权限。
		if (viewerUuid && viewerUuid === targetUuid) {
			return true
		}

		// 获取目标用户的隐私设置
		const { collectionName, schemaInstance } = UserSettingsSchema
		type UserSettings = InferSchemaType<typeof schemaInstance>
		const where: QueryType<UserSettings> = {
			UUID: targetUuid,
		}
		const select: SelectType<UserSettings> = {
			userPrivaryVisibilitiesSetting: 1,
		}
		// 权限读取主节点，避免在修改隐私设置或取消关注后继续按旧权限放行。
		const result = await selectDataFromMongoDB<UserSettings>(where, select, schemaInstance, collectionName, { readPreference: 'primary' })

		if (!result.success || !result.result) {
			return false
		}
		// 设置页写入 privary.*，旧记录也可能使用 privacy.*。两者同时存在时须满足每一条限制。
		const rules = result.result[0]?.userPrivaryVisibilitiesSetting?.filter(setting =>
			setting.privaryId === `privary.${list}` || setting.privaryId === `privacy.${list}`,
		) ?? []
		// private 只允许本人查看。遇到未知的可见性也拒绝其他人访问。
		if (rules.some(rule => rule.visibilitiesType !== 'public' && rule.visibilitiesType !== 'following')) {
			return false
		}
		// public 表示所有人都能看。未设置时默认公开。
		if (!rules.some(rule => rule.visibilitiesType === 'following')) {
			return true
		}
		// following 仅关注者可见，需要检查查看者是否关注了目标用户。
		if (!viewerUuid) {
			return false
		}

		const { collectionName: followingCollectionName, schemaInstance: followingSchemaInstance } = FollowingSchema
		type Following = InferSchemaType<typeof followingSchemaInstance>
		const followingWhere: QueryType<Following> = { followerUuid: viewerUuid, followingUuid: targetUuid }
		const followingSelect: SelectType<Following> = { _id: 1 }
		const followingResult = await selectDataFromMongoDB<Following>(followingWhere, followingSelect, followingSchemaInstance, followingCollectionName, { readPreference: 'primary' })
		return followingResult.success && followingResult.result?.length > 0
	} catch (error) {
		logging('ERROR', '检查隐私权限失败：', error)
		return false
	}
}
