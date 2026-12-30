/**
 * PR #119　动态分组账号与封面、评论赞踩、旧用户名、邮箱验证码、视频标签及开发环境视频数据重建
 *
 * develop 和 production 分别执行一次。
 * 1. 准备本版本的镜像。从源码运行时，在项目根目录依次执行 npm ci 和 npm run build。
 * 2. 暂停资料编辑与审核、评论发布与删除、评论和视频赞踩，以及普通和 2FA 邮箱验证码的发送与校验。
 *    暂停标签创建及视频读写（含首页、详情、搜索、投稿、审核和删除），避免旧实例按已移除的字段读取或屏蔽标签。
 *    暂停动态分组的读写、封面上传和 RBAC 接口及角色权限编辑，等旧请求完成。
 *    备份业务库（含 rbac-api-lists、rbac-roles）、Elasticsearch 视频索引及受影响的封面原图。
 *    确认 blocked 角色未获视频及评论的赞踩和取消权限。脚本在写入前检查角色互斥，若发现
 *    blocked 与其他角色共存，按提示核对 UID，在管理端修正角色后重跑。脚本不会替用户决定是否解封。
 * 3. 通过部署密钥设置 COMMENT_VOTE_MIGRATION_URI（含认证和 TLS 选项）和 MONGODB_NAME（业务库名），
 *    运行 node migrations/pr-119.mjs --list-feed-group-covers，按分组记录 _id 核对清单。清单不显示用户 UUID 或原地址。
 *    旧图名含用户 UUID 时，在本环境的 Cloudflare Images 账号按清单的目标 ID 重传，并从原图文件名中去掉用户 UUID。
 *    外链、自定义域名或来源不明的封面需要人工核对。通过官方渠道重传并把图片 ID 填回该记录的 customCover，
 *    或由管理员确认清除封面后置为空字符串。脚本不会下载外链或清除原图。
 *    存在非空封面时，设置本环境的 CF_IMAGES_ENDPOINT_URL 和可读取图片详情的 CF_IMAGES_TOKEN。
 *    再次运行清单命令可检查图片是否就绪。核对连接指向的环境后执行对应的命令。
 *    develop 先确认已备份以下三个旧集合，迁移账号有列出集合、查看索引和删除这些集合的权限。
 *    develop（SERVER_ENV 为 dev 或 stg）：node migrations/pr-119.mjs --reset-dev-video-data
 *    production：node migrations/pr-119.mjs
 *    使用同一环境的 ELASTICSEARCH_CLUSTER_HOST、
 *    ELASTICSEARCH_ADMIN_USERNAME 和 ELASTICSEARCH_ADMIN_PASSWORD 运行 node migrations/pr-119.mjs --search。
 *    集群使用私有 CA 时，通过 NODE_EXTRA_CA_CERTS 提供 CA 证书路径。
 * 4. 核对输出的数据库名及各项迁移的完成状态。新版后端启动时会建立赞踩表、评论和视频原表及
 *    归档表的索引。若唯一索引报告重复键，先核对重复记录。前后端均已就绪后恢复写入。
 *    四个评论赞踩接口都接收 { videoId, commentRoute }，例如 { videoId: 13, commentRoute: '13.2' }。
 *    检查 /video/comment/upvote、/video/comment/downvote 及各自的 /cancel 授权。首次执行时，
 *    未配置的评论接口继承对应视频接口的授权，跳过 blocked 角色。已配置的授权保留，重跑不恢复已撤销的权限。
 *    空库初始化时需在控制台登记并授权这些路径。回退时从备份恢复对应的接口及角色，移除
 *    schema-migrations 中的 comment-vote-permissions-pr119 标记。
 *
 * 各项分别记录完成状态。中断时保持暂停，重跑同一条命令即可继续。
 * 仅 develop 首次执行 --reset-dev-video-data 时删除 video-upvotes、video-downvotes 和旧版 video-watch-records。
 * 已有 (UUID, videoId) 唯一索引的观看记录及已有的 video-votes 均保留。
 * 新版启动时建立 video-votes 和 video-watch-records 及各自的唯一索引，不导入旧视频赞踩或观看记录。
 * 保留 videos.watchedCount 和浏览历史。重建当天，重建前已观看的用户再次打开同一视频可能多计一次。
 * 核对观看记录的 (UUID, videoId) 唯一索引后再恢复访问。回退时停写，从备份恢复上述三个旧集合及索引，
 * 并移除 schema-migrations 中的 reset-dev-video-collections-pr119 完成标记，以便再次升级。生产环境无需清空集合。
 * 首次迁移评论时，从旧点赞表和点踩表取每人最后一条有效记录，时间相同取较大的原记录 ID。
 * 已完成旧版评论单表迁移时，只读 video-comment-votes 的当前状态，避免重新导入已经取消的赞踩。
 * 用原评论的 _id 找到 commentRoute，跳过已删除的评论和旧双表中视频错配的记录。新版使用
 * video-comment-reactions，以 (commentRoute, UUID) 唯一标识赞踩。已迁移到 video-comment-route-votes 的环境直接读取该表。原集合保留用于回退。首次合并后按路由算出每条评论的初始赞数和踩数，包括零。
 * 已执行过旧版脚本的环境也需重跑本命令。脚本会从评论和已删除评论中移除两个版本号和待核对标记，保留已有赞数和踩数。
 * 旧版本将私人 UUID 用作用户名时，替换成不含身份信息的随机用户名。
 * 管理员删除视频从 DELETE /video/delete 改为 DELETE /video/adminDeleteVideo。测试和生产环境均须在停写窗口
 * 重跑 node migrations/pr-119.mjs。脚本在 rbac-api-lists 中原地改名，保留接口 UUID，并在 rbac-roles
 * 中替换原角色的路径。核对旧路径的登记和授权均为零，新路径的角色与备份中的原角色一致，再切换后端和 Cerasus。
 * 若两条路径均已登记、角色授权缺少登记或新路径有额外授权，先按备份核对并修正冲突，再重跑。
 * 中断后可重跑。回退时暂停删除和权限编辑，从备份恢复该接口的登记及对应授权，再切回旧版前后端。
 * 动态分组按 user-auths 中的账号回填 feedGroupCreatorUid 和 uidList，保留现有 UUID 和成员顺序。
 * 已运行过旧版脚本的环境也要执行本命令。如果账号缺失或标识无效，按报错中的分组记录 _id 核对账号和成员关联后重跑。
 * 每次执行都会重新核对两种标识，只写入有差异的分组。回退到只写 UUID 的后端后，再次升级时须暂停分组读写并重跑本命令。
 * 动态分组取消审核。每次执行都会清除 feed-groups 的 isUpdatedAfterReview 字段，并从角色和接口目录移除
 * /feed/administratorApproveFeedGroupInfoChange。若需回退并恢复旧审核功能，先从备份恢复分组审核状态及该路径的登记和授权。
 * 分组封面改用 POST /feed/updateFeedGroupCover。首次迁移继承 /feed/createOrEditFeedGroupInfo 的接口分类及管理者，
 * 给持有原编辑权限的角色追加新权限，原路径继续用于改名。已有新路径的登记和授权保留，完成后重跑不会恢复撤销的授权。
 * 旧角色已有授权但缺少路径登记时，先在控制台补登记原路径或新路径，再运行同一命令。
 * 尚未配置这两个接口的空库不授予任何权限；初始化 RBAC 时由管理员登记新路径并按需授权。
 * 非空分组封面只保存本站官方上传的图片 ID。原图名仅移除用户 UUID，保留随机串和时间戳。
 * 历史 imagedelivery.net 地址在核对交付账号后改存图片 ID。每次执行均按去重后的 ID 核对本账号内已上传且可公开访问的图片。
 * 所有分组通过后才更新引用，中途停止可继续执行。通过清单核对无待处理项，备份已迁移的引用，再清理带用户 UUID 的旧图
 * （含已无分组引用的旧图）及 CDN 缓存，并确认旧地址已无法访问。
 * 若回退旧后端并恢复整库备份，先恢复已迁移的 customCover 和新图，再开放分组读取。旧后端的封面上传和写入应继续暂停。
 * 两类邮箱验证码缺少 lastVerifierAttemptDate 或值为 null 时，用该记录的 verificationCreatedDate 回填，保留已有校验次数。
 * 若无法取得数值型时间戳，按报错中的集合和记录 ID 核对并修复数据，再重跑迁移。
 * 视频及归档视频仅保留有序的 videoTagIds。脚本先核对标签主表，再逐条核对副本后原子替换。
 * 标签缺少布尔标记、关联不存在或副本与主表不同会中止，按错误中的记录核对并修正后重跑。
 * --search 清除视频搜索索引中的旧标签字段和视频分区 videoCategory。已运行过旧版 --search 的环境也需重跑一次。
 * 两条命令都成功后再切换新后端。
 * 如需回退标签变更，恢复迁移前的视频、归档视频及搜索索引备份，再启用旧后端。
 * 恢复写入后如需回退，先将新状态迁回旧表，或恢复至经确认的备份。
 *
 * 用户的赞踩状态改变后，按实际变化增减评论上的数量。如果明细已保存、计数漏写，数量就会有偏差。
 * 评论列表直接读取这两个数，负数按 0 返回。登录用户另查自己的赞踩状态。
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { pathToFileURL } from 'node:url'
import { Client } from '@elastic/elasticsearch'
import mongoose from 'mongoose'
import { VideoCommentVoteSchema } from '../dist/dbPool/schema/VideoCommentSchema.js'
import { VideoDocument } from '../dist/elasticsearchPool/template/VideoDocument.js'

function legacyCommentVotes(direction) {
	return [
		{ $match: { invalidFlag: false, deleteFlag: false } },
		{ $set: { direction } },
	]
}

async function rebuildCommentCounts(db, routes) {
	const counts = new Map(routes.map(route => [route, { upvoteCount: 0, downvoteCount: 0 }]))
	const groups = db.collection(VideoCommentVoteSchema.collectionName).aggregate([
		{ $match: { commentRoute: { $in: routes } } },
		{ $group: { _id: { commentRoute: '$commentRoute', direction: '$direction' }, n: { $sum: 1 } } },
	])
	for await (const { _id, n } of groups) {
		const field = _id.direction === 'upvote' ? 'upvoteCount' : 'downvoteCount'
		counts.get(_id.commentRoute)[field] = n
	}
	await db.collection('video-comments').bulkWrite(routes.map(commentRoute => ({
		updateOne: {
			filter: { commentRoute },
			update: { $set: counts.get(commentRoute) },
		},
	})))
}

/**
 * 在暂停评论写入的数据库中合并点赞和点踩记录，并重新计算所有评论的数量。
 * @param db 已选择目标数据库的 MongoDB 连接
 * @returns 本次是否执行了迁移
 */
export async function migrateCommentVotes(db) {
	const migrations = db.collection('schema-migrations')
	const migrationId = 'comment-route-uuid-v3'
	if (await migrations.findOne({ _id: migrationId })) {
		return false
	}
	const { collectionName, schemaInstance } = VideoCommentVoteSchema
	const comments = db.collection('video-comments')
	const invalidRoute = await comments.findOne({ $or: [
		{ $expr: { $ne: [{ $type: '$commentRoute' }, 'string'] } },
		{ commentRoute: { $not: /\S/ } },
	] }, { projection: { _id: 1 } })
	if (invalidRoute) {
		throw new Error(`评论 ${invalidRoute._id} 缺少有效的 commentRoute，请核对原评论路由后重跑迁移`)
	}
	await comments.createIndex({ commentRoute: 1 }, { unique: true })
	for (const [keys, options] of schemaInstance.indexes()) {
		await db.collection(collectionName).createIndex(keys, options)
	}

	// 旧版单表可能已经收到新的赞踩和取消操作。完成标记决定哪一份数据是当前状态。
	const routeMigration = await migrations.findOne({ _id: 'comment-route-vote-v2' })
	const singleTableMigration = await migrations.findOne({ _id: 'single-comment-vote-v1' })
	let source = 'video-comment-route-votes'
	const readVotes = []
	if (routeMigration) {
		readVotes.push(
			{ $lookup: { from: 'video-comments', localField: 'commentRoute', foreignField: 'commentRoute', as: 'comment', pipeline: [{ $project: { _id: 1 } }] } },
			{ $match: { 'comment.0': { $exists: true } } },
		)
	} else {
		source = singleTableMigration ? 'video-comment-votes' : 'video-comment-upvotes'
		if (!singleTableMigration) {
			readVotes.push(...legacyCommentVotes('upvote'),
				{ $unionWith: { coll: 'video-comment-downvotes', pipeline: legacyCommentVotes('downvote') } })
		}
		readVotes.push(
			{ $set: { commentObjectId: { $convert: { input: '$commentId', to: 'objectId', onError: null, onNull: null } } } },
			{ $lookup: { from: 'video-comments', localField: 'commentObjectId', foreignField: '_id', as: 'comment', pipeline: [{ $project: { commentRoute: 1, videoId: 1 } }] } },
			{ $unwind: '$comment' },
			{ $set: { commentRoute: '$comment.commentRoute' } },
		)
		if (!singleTableMigration) {
			readVotes.push({ $match: { $expr: { $eq: ['$videoId', '$comment.videoId'] } } })
		}
	}
	// 极早期只有 UID 的明细需要通过账号表补齐身份。找不到账号时保留原表并中止，避免误合并。
	const missingUuid = { UUID: { $not: /\S/ } }
	const identity = [
		{ $lookup: { from: 'user-auths', localField: 'uid', foreignField: 'uid', as: 'account', pipeline: [{ $project: { UUID: 1 } }, { $limit: 1 }] } },
		{ $set: { UUID: { $first: '$account.UUID' } } },
	]
	const votes = db.collection(source)
	const [unresolved] = await votes.aggregate([...readVotes, { $match: missingUuid }, ...identity,
		{ $match: missingUuid }, { $limit: 1 }, { $project: { _id: 1 } }]).toArray()
	if (unresolved) {
		throw new Error('评论赞踩明细缺少有效账号，请核对原表和 user-auths 后重跑迁移')
	}
	// 大多数记录已有 UUID，只对缺少 UUID 的记录查询账号。
	await votes.aggregate([
		...readVotes, { $match: { UUID: /\S/ } },
		{ $unionWith: { coll: source, pipeline: [...readVotes, { $match: missingUuid }, ...identity] } },
		{ $sort: { editDateTime: -1, _id: -1, direction: 1 } },
		{ $group: { _id: { commentRoute: '$commentRoute', UUID: '$UUID' }, direction: { $first: '$direction' } } },
		{ $project: { _id: 0, commentRoute: '$_id.commentRoute', UUID: '$_id.UUID', direction: 1 } },
		{ $out: collectionName },
	], { allowDiskUse: true }).toArray()

	// 从评论表遍历，以便把没有任何赞踩的评论也归零。
	const cursor = comments.find({}, { projection: { _id: 0, commentRoute: 1 } }).sort({ commentRoute: 1 })
	let routes = []
	for await (const { commentRoute } of cursor) {
		routes.push(commentRoute)
		if (routes.length === 500) {
			await rebuildCommentCounts(db, routes)
			routes = []
		}
	}
	if (routes.length) {
		await rebuildCommentCounts(db, routes)
	}
	await migrations.insertOne({ _id: migrationId, completedAt: new Date() })
	return true
}

/** 清理旧版评论赞踩使用的版本号和待核对标记。 */
async function removeCommentVoteRecountFields(db) {
	const migrations = db.collection('schema-migrations')
	const marker = 'remove-comment-vote-recount-fields-pr119'
	if (await migrations.findOne({ _id: marker })) {
		return 0
	}
	let changed = 0
	for (const collectionName of ['video-comments', 'removed-video-comments']) {
		const result = await db.collection(collectionName).updateMany({}, {
			$unset: { voteRevision: '', voteRecountRevision: '', voteRecountPending: '' },
		})
		changed += result.modifiedCount
	}
	await migrations.insertOne({ _id: marker, completedAt: new Date() })
	return changed
}

/**
 * 一次性删除仅在 develop 使用的三个旧集合，新版启动时会创建视频赞踩和观看记录集合。
 * @param db 已暂停读写的开发环境业务库
 * @returns 本次是否执行了清理
 */
async function resetDevVideoCollections(db) {
	const migrations = db.collection('schema-migrations')
	const migrationId = 'reset-dev-video-collections-pr119'
	if (await migrations.findOne({ _id: migrationId })) {
		return false
	}
	const oldCollections = ['video-upvotes', 'video-downvotes', 'video-watch-records']
	const existing = await db.listCollections({ name: { $in: oldCollections } }, { nameOnly: true }).toArray()
	for (const { name } of existing) {
		// 如果新版已先启动，保留它写入的观看记录。
		if (name === 'video-watch-records') {
			const indexes = await db.collection(name).indexes()
			if (indexes.some(index => index.unique && isDeepStrictEqual(index.key, { UUID: 1, videoId: 1 }))) {
				continue
			}
		}
		await db.dropCollection(name)
	}
	await migrations.insertOne({ _id: migrationId, completedAt: new Date() })
	return true
}

/**
 * 替换旧版本清空用户资料时用用户 UUID 生成的公开用户名。
 * @param db 目标业务数据库
 * @returns 此次替换的用户名数量
 */
export async function migratePrivateUsernames(db) {
	const migrations = db.collection('schema-migrations')
	const marker = 'private-usernames-pr119'
	if (await migrations.findOne({ _id: marker })) {
		return 0
	}
	const profiles = db.collection('user-infos')
	const oldName = /^(?:[a-z0-9]{24}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?:_[a-z0-9]{6})?$/i
	const candidates = profiles.find({ username: oldName }, { projection: { username: 1, UUID: 1 } })
	let changed = 0
	for await (const profile of candidates) {
		if (profile.username.split('_')[0].toLowerCase() !== profile.UUID?.toLowerCase()) {
			continue
		}
		// 条件包含原名，恢复中断的迁移时可保留已完成的更名。
		const username = `user_${randomBytes(6).toString('hex')}`
		if (await profiles.findOne({ username }, { collation: { locale: 'en', strength: 2 }, projection: { _id: 1 } })) {
			throw new Error('生成的替代用户名已存在，请重跑迁移')
		}
		const result = await profiles.updateOne({ _id: profile._id, username: profile.username }, { $set: { username } })
		changed += result.modifiedCount
	}
	await migrations.insertOne({ _id: marker, completedAt: new Date() })
	return changed
}

/** 按分组中已有的 UUID 补齐创建者和成员的公开 UID。 */
async function migrateFeedGroupUids(db) {
	const groups = db.collection('feed-groups')
	const accounts = db.collection('user-auths')
	const projection = { feedGroupCreatorUuid: 1, feedGroupCreatorUid: 1, uuidList: 1, uidList: 1 }
	let changed = 0
	for await (const group of groups.find({}, { projection })) {
		const label = `feed-groups 记录 ${group._id}`
		if (typeof group.feedGroupCreatorUuid !== 'string' || !group.feedGroupCreatorUuid || !Array.isArray(group.uuidList)
			|| group.uuidList.some(uuid => typeof uuid !== 'string' || !uuid)) {
			throw new Error(`${label} 的创建者 UUID 或成员 UUID 列表无效`)
		}
		const uuids = [...new Set([group.feedGroupCreatorUuid, ...group.uuidList])]
		const uidByUuid = new Map()
		const seenUids = new Set()
		for await (const account of accounts.find({ UUID: { $in: uuids } }, { projection: { _id: 0, UUID: 1, uid: 1 } })) {
			if (!Number.isSafeInteger(account.uid) || account.uid <= 0 || seenUids.has(account.uid) || uidByUuid.has(account.UUID)) {
				throw new Error(`${label} 关联的账号标识无效或重复，请核对 user-auths`)
			}
			uidByUuid.set(account.UUID, account.uid)
			seenUids.add(account.uid)
		}
		const feedGroupCreatorUid = uidByUuid.get(group.feedGroupCreatorUuid)
		if (feedGroupCreatorUid === undefined) {
			throw new Error(`${label} 找不到创建者账号`)
		}
		const uidList = group.uuidList.map((uuid, index) => {
			const uid = uidByUuid.get(uuid)
			if (uid === undefined) {
				throw new Error(`${label} 的第 ${index + 1} 个成员找不到账号`)
			}
			return uid
		})
		if (group.feedGroupCreatorUid === feedGroupCreatorUid && isDeepStrictEqual(group.uidList, uidList)) {
			continue
		}
		const result = await groups.updateOne(
			{ _id: group._id, feedGroupCreatorUuid: group.feedGroupCreatorUuid, uuidList: group.uuidList },
			{ $set: { feedGroupCreatorUid, uidList } },
		)
		if (!result.matchedCount) {
			throw new Error(`${label} 在迁移期间发生变更，请暂停分组写入后重跑`)
		}
		changed += result.modifiedCount
	}
	return changed
}

/** 将官方分组封面统一为图片 ID。先核对所有引用和目标图片，再修改数据库。 */
async function migrateFeedGroupCovers(db, listOnly = false) {
	const groups = db.collection('feed-groups')
	const officialUrl = /^https:\/\/imagedelivery\.net\/(?<account>[A-Za-z0-9_-]+)\/(?<id>[A-Za-z0-9-]+)\/[A-Za-z0-9_-]+(?:[?#][^\s]*)?$/
	const legacyOwner = '[A-Za-z0-9]{24}|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}'
	const imageName = new RegExp(`^feed-group-cover-(?:(?<owner>${legacyOwner})-)?(?<suffix>[A-Za-z0-9]{32}-\\d+)$`)
	const privateFileName = new RegExp(`feed-group-cover-(?:${legacyOwner})-`, 'i')
	const referencesById = new Map()
	let pending = 0
	let blocked = 0
	for await (const { _id, customCover } of groups.find({}, { projection: { customCover: 1 } })) {
		if (customCover === undefined || customCover === null || customCover === '') continue
		const url = typeof customCover === 'string' && officialUrl.exec(customCover)?.groups
		const image = typeof customCover === 'string' && imageName.exec(url?.id ?? customCover)?.groups
		if (!image) {
			console.error('feed-groups', _id.toString(), '需要人工处理：请通过官方渠道重传，或确认清除该封面')
			blocked++
			continue
		}
		const imageId = `feed-group-cover-${image.suffix}`
		if (!referencesById.has(imageId)) referencesById.set(imageId, [])
		referencesById.get(imageId).push({ _id, customCover, owner: image.owner, deliveryAccount: url?.account })
		if (customCover !== imageId) {
			pending++
			if (listOnly) console.info('feed-groups', _id.toString(), '目标图片 ID', imageId)
		}
	}

	// 只向部署配置中的 Cloudflare 账号查询图片。用户保存的地址不会被请求。
	const imagesApi = process.env.CF_IMAGES_ENDPOINT_URL?.match(/^(https:\/\/api\.cloudflare\.com\/client\/v4\/accounts\/[a-z0-9]+\/images)\/v2\/direct_upload\/?$/i)?.[1]
	const token = process.env.CF_IMAGES_TOKEN
	const canVerify = !!imagesApi && !!token
	for (const [imageId, references] of referencesById) {
		const owners = new Set(references.map(item => item.owner).filter(Boolean))
		let problem
		let variants = []
		if (owners.size > 1) {
			problem = '不同旧图使用了相同的目标 ID，请核对原图后分别重传'
		} else if (canVerify) {
			const response = await fetch(`${imagesApi}/v1/${imageId}`, { headers: { Authorization: `Bearer ${token}` }, redirect: 'error' })
			if (!response.ok) {
				problem = `查询目标图片失败（HTTP ${response.status}），请核对账号、权限和上传结果`
			} else {
				const { success, result } = await response.json()
				if (success !== true || result?.id !== imageId || result.draft || result.requireSignedURLs !== false
					|| typeof result.uploaded !== 'string' || !result.uploaded) {
					problem = '目标图片尚不能公开使用，请核对上传结果'
				} else if (privateFileName.test(result.filename) || [...owners].some(owner => result.filename?.toLowerCase().includes(owner.toLowerCase()))) {
					problem = '目标图片的原始文件名仍含用户标识，请更名后重新上传'
				} else {
					variants = Array.isArray(result.variants) ? result.variants : []
				}
			}
		}
		for (const { _id, deliveryAccount } of references) {
			// Cloudflare 的交付账号标识与 API 账号 ID 不同，以受信接口返回的公开地址核对历史 URL。
			const accountMismatch = deliveryAccount && canVerify && !variants.some(url =>
				typeof url === 'string' && url.startsWith(`https://imagedelivery.net/${deliveryAccount}/${imageId}/`),
			)
			if (problem || accountMismatch) {
				console.error('feed-groups', _id.toString(), '需要人工处理：', problem ?? '封面交付地址不属于当前账号，请核对原图')
				blocked++
			}
		}
	}
	if (referencesById.size && !canVerify) {
		const message = '核对非空分组封面需要设置 CF_IMAGES_ENDPOINT_URL 和 CF_IMAGES_TOKEN'
		if (!listOnly) throw new Error(message)
		console.info(message)
	}
	if (blocked) throw new Error(`共有 ${blocked} 条动态分组封面需要人工处理，请按记录 _id 核对后重跑`)
	if (listOnly) return pending

	for (const [imageId, references] of referencesById) {
		for (const { _id, customCover } of references) {
			if (customCover === imageId) continue
			const updated = await groups.updateOne({ _id, customCover }, { $set: { customCover: imageId } })
			if (!updated.matchedCount) throw new Error(`feed-groups 记录 ${_id} 在迁移期间发生变化，请暂停分组写入后重跑`)
		}
	}
	return pending
}

/** 按点赞、点踩和各自的取消操作分别继承视频权限，保留管理员已配置的评论权限。 */
async function migrateCommentVotePermissions(db) {
	const migrations = db.collection('schema-migrations')
	const marker = 'comment-vote-permissions-pr119'
	const progress = await migrations.findOne({ _id: marker })
	if (progress?.completedAt) return 0

	const apiPaths = db.collection('rbac-api-lists')
	const roles = db.collection('rbac-roles')
	// 迁移中断后，不能把只写入部分角色的权限误判为管理员原有的授权。
	const configuredPaths = progress?.configuredPaths ?? (await roles.distinct('apiPathPermissions'))
		.filter(path => typeof path === 'string' && path.startsWith('/video/comment/'))
	if (!progress) await migrations.insertOne({ _id: marker, configuredPaths })

	let added = 0
	for (const [action, description] of [
		['upvote', '点赞'], ['downvote', '点踩'], ['upvote/cancel', '取消点赞'], ['downvote/cancel', '取消点踩'],
	]) {
		const videoPath = `/video/${action}`
		const apiPath = `/video/comment/${action}`
		const registered = await apiPaths.findOne({ apiPath }, { projection: { _id: 1 } })
		if (!registered) {
			const source = await apiPaths.findOne({ apiPath: videoPath }, {
				projection: { _id: 0, apiPathType: 1, apiPathColor: 1, creatorUuid: 1, lastEditorUuid: 1 },
			})
			if (!source) {
				if (await roles.findOne({ apiPathPermissions: { $in: [videoPath, apiPath] } })) {
					throw new Error(`角色已有赞踩权限，请先补登记 ${videoPath} 或 ${apiPath} 后重跑`)
				}
				continue
			}
			if (!source.creatorUuid || !source.lastEditorUuid) throw new Error(`请先核对 ${videoPath} 的 RBAC 管理者后重跑`)
			const now = Date.now()
			await apiPaths.updateOne({ apiPath }, { $setOnInsert: {
				...source, apiPathUuid: randomUUID(), apiPathDescription: `视频评论${description}`,
				createDateTime: now, editDateTime: now,
			} }, { upsert: true })
		}
		if (configuredPaths.includes(apiPath)) continue
		const result = await roles.updateMany({ roleName: { $ne: 'blocked' }, apiPathPermissions: videoPath }, { $addToSet: { apiPathPermissions: apiPath } })
		added += result.modifiedCount
	}
	await migrations.updateOne({ _id: marker }, { $set: { completedAt: new Date() } })
	return added
}

/** 把编辑分组已有的封面权限迁到独立路径。迁移结束后，管理员可以单独撤销这项权限。 */
async function migrateFeedGroupCoverPermissions(db) {
	const migrations = db.collection('schema-migrations')
	const marker = 'feed-group-cover-permission-pr119'
	if (await migrations.findOne({ _id: marker })) return 0

	const editPath = '/feed/createOrEditFeedGroupInfo'
	const coverPath = '/feed/updateFeedGroupCover'
	const apiPaths = db.collection('rbac-api-lists')
	const roles = db.collection('rbac-roles')
	if (!await apiPaths.findOne({ apiPath: coverPath }, { projection: { _id: 1 } })) {
		const inheritedFields = await apiPaths.findOne({ apiPath: editPath }, {
			projection: { _id: 0, apiPathType: 1, apiPathColor: 1, creatorUuid: 1, lastEditorUuid: 1 },
		})
		if (inheritedFields) {
			if (!inheritedFields.creatorUuid || !inheritedFields.lastEditorUuid) {
				throw new Error('原动态分组编辑接口缺少 RBAC 管理者，请修复原登记或在控制台登记封面更新接口后重跑')
			}
			const now = Date.now()
			await apiPaths.updateOne({ apiPath: coverPath }, { $setOnInsert: {
				...inheritedFields, apiPathUuid: randomUUID(), apiPathDescription: '更新动态分组封面',
				createDateTime: now, editDateTime: now,
			} }, { upsert: true })
		} else if (await roles.findOne({ apiPathPermissions: { $in: [editPath, coverPath] } }, { projection: { _id: 1 } })) {
			throw new Error('角色含有动态分组编辑或封面权限，但缺少对应的 RBAC 路径登记，请在控制台登记原编辑或封面更新接口后重跑')
		}
	}
	const result = await roles.updateMany({ apiPathPermissions: editPath }, { $addToSet: { apiPathPermissions: coverPath } })
	await migrations.updateOne({ _id: marker }, { $setOnInsert: { completedAt: new Date() } }, { upsert: true })
	return result.modifiedCount
}

/**
 * 将管理员删除视频的接口登记和原角色授权迁到新路径。
 * @param db 业务数据库
 * @returns 本次修改的接口登记数和角色数
 */
async function migrateAdminDeleteVideoPermission(db) {
	const oldPath = '/video/delete'
	const newPath = '/video/adminDeleteVideo'
	const apiPaths = db.collection('rbac-api-lists')
	const roles = db.collection('rbac-roles')
	const paths = await apiPaths.find({ apiPath: { $in: [oldPath, newPath] } }, { projection: { apiPath: 1 } }).toArray()
	if (paths.length > 1) {
		throw new Error('管理员删除视频的新旧路径登记冲突，请按备份核对并保留原接口登记后重跑')
	}
	if (paths.length === 0 && await roles.findOne({ apiPathPermissions: { $in: [oldPath, newPath] } })) {
		throw new Error('管理员删除视频有角色授权但缺少接口登记，请按备份恢复登记后重跑')
	}
	if (paths[0]?.apiPath === oldPath && await roles.findOne({ apiPathPermissions: { $eq: newPath, $ne: oldPath } })) {
		throw new Error('有角色只持有管理员删除视频的新路径，请核对并移除额外授权后重跑')
	}

	// 先改目录。若中断，重跑时继续处理仍含旧路径的角色。
	const renamed = await apiPaths.updateOne({ apiPath: oldPath }, { $set: { apiPath: newPath } })
	const updated = await roles.updateMany({ apiPathPermissions: oldPath }, [{ $set: {
		apiPathPermissions: { $concatArrays: [
			{ $filter: { input: '$apiPathPermissions', as: 'path', cond: { $not: [{ $in: ['$$path', [oldPath, newPath]] }] } } },
			[newPath],
		] },
	} }])
	return { 接口登记数: renamed.modifiedCount, 角色数: updated.modifiedCount }
}

/** 清除私有动态分组已废弃的审核标记、角色授权和接口登记。 */
async function removeFeedGroupReview(db) {
	const reviewPath = '/feed/administratorApproveFeedGroupInfoChange'
	const groups = await db.collection('feed-groups').updateMany(
		{ isUpdatedAfterReview: { $exists: true } }, { $unset: { isUpdatedAfterReview: '' } },
	)
	const roles = await db.collection('rbac-roles').updateMany(
		{ apiPathPermissions: reviewPath }, { $pull: { apiPathPermissions: reviewPath } },
	)
	const paths = await db.collection('rbac-api-lists').deleteMany({ apiPath: reviewPath })
	return { 分组数: groups.modifiedCount, 角色数: roles.modifiedCount, 接口登记数: paths.deletedCount }
}

/** 用验证码创建时间补齐旧记录的校验计数日期。 */
async function migrateEmailVerifierAttemptDates(db) {
	const migrations = db.collection('schema-migrations')
	const marker = 'email-verifier-attempt-date-pr119'
	if (await migrations.findOne({ _id: marker })) {
		return 0
	}
	let changed = 0
	for (const name of ['general-email-verification-codes', 'general-2fa-email-verification-codes']) {
		const codes = db.collection(name)
		const attemptDate = { $ifNull: ['$lastVerifierAttemptDate', '$verificationCreatedDate'] }
		const invalid = await codes.findOne({ $expr: { $not: [{ $isNumber: attemptDate }] } }, { projection: { _id: 1 } })
		if (invalid) {
			throw new Error(`${name} 记录 ${invalid._id} 缺少有效的校验计数日期，请核对 lastVerifierAttemptDate 和 verificationCreatedDate 后重跑迁移`)
		}
		const result = await codes.updateMany({ lastVerifierAttemptDate: null }, [
			{ $set: { lastVerifierAttemptDate: '$verificationCreatedDate' } },
		])
		changed += result.modifiedCount
	}
	await migrations.insertOne({ _id: marker, completedAt: new Date() })
	return changed
}

// 只比较业务字段，旧副本与主表各自生成的子文档 _id 和编辑时间可以不同。
function tagNamesForComparison(languages) {
	if (!Array.isArray(languages) || !languages.every(language =>
		typeof language?.lang === 'string' && Array.isArray(language.tagName)
		&& language.tagName.every(name => typeof name?.name === 'string'
			&& typeof name.isDefault === 'boolean' && typeof name.isOriginalTagName === 'boolean'),
	)) {
		return null
	}
	return languages.map(({ lang, tagName }) => ({
		lang,
		tagName: tagName.map(({ name, isDefault, isOriginalTagName }) => ({ name, isDefault, isOriginalTagName })),
	}))
}

function readVideoTagIds(video, masterTags, record) {
	let videoTagIds = []
	for (const field of ['videoTagIds', 'videoTagList', 'videoTags']) {
		const items = video[field]
		if (items === null || items === undefined) continue
		if (!Array.isArray(items)) {
			throw new Error(`${record} 的 ${field} 不是数组`)
		}
		const ids = items.map(item => {
			const id = typeof item === 'number' ? item : item?.tagId
			const masterNames = masterTags.get(id)
			if (!masterNames) {
				throw new Error(`${record} 的 ${field} 引用了主表中不存在的标签 ${id}`)
			}
			if (item?.tagNameList !== undefined && !isDeepStrictEqual(tagNamesForComparison(item.tagNameList), masterNames)) {
				throw new Error(`${record} 的标签 ${id} 与 video-tags 的名称或标记不一致，请核对后重跑`)
			}
			if (item?.tag !== undefined && !masterNames.some(language => language.tagName.some(entry => entry.name === item.tag))) {
				throw new Error(`${record} 的旧标签 ${id} 在 video-tags 中找不到名称「${item.tag}」`)
			}
			return id
		})
		if (ids.length) {
			if (videoTagIds.length && !isDeepStrictEqual(videoTagIds, ids)) {
				throw new Error(`${record} 的标签 ID 列表互不相符，请核对 ${field}`)
			}
			videoTagIds = ids
		}
	}
	return videoTagIds
}

async function migrateVideoTags(db) {
	const migrations = db.collection('schema-migrations')
	const marker = 'video-tag-ids-pr119'
	if (await migrations.findOne({ _id: marker })) return 0
	const masterTags = new Map()
	for await (const tag of db.collection('video-tags').find({}, { projection: { tagId: 1, tagNameList: 1 } })) {
		const names = tagNamesForComparison(tag.tagNameList)
		if (!names || !Number.isSafeInteger(tag.tagId) || masterTags.has(tag.tagId)) {
			throw new Error(`video-tags 记录 ${tag._id} 的标签 ID、名称或布尔标记无效，或标签 ID 重复`)
		}
		masterTags.set(tag.tagId, names)
	}
	let changed = 0
	for (const name of ['videos', 'removed-videos']) {
		const collection = db.collection(name)
		const projection = { videoId: 1, videoTagIds: 1, videoTagList: 1, videoTags: 1 }
		for await (const video of collection.find({}, { projection })) {
			const ids = readVideoTagIds(video, masterTags, `${name} 记录 ${video._id}（视频 ${video.videoId}）`)
			const result = await collection.updateOne({ _id: video._id }, {
				$set: { videoTagIds: ids }, $unset: { videoTagList: '', videoTags: '' },
			})
			changed += result.modifiedCount
		}
	}
	await migrations.insertOne({ _id: marker, completedAt: new Date() })
	return changed
}

/** 清理旧视频搜索文档中的标签和分区，重复执行时跳过已清理的文档。 */
async function removeIndexedVideoTagsAndCategory() {
	const hosts = process.env.ELASTICSEARCH_CLUSTER_HOST
	const username = process.env.ELASTICSEARCH_ADMIN_USERNAME
	const password = process.env.ELASTICSEARCH_ADMIN_PASSWORD
	if (!hosts || !username || !password) throw new Error('请设置本环境的 Elasticsearch 集群地址和管理员凭据')
	const client = new Client({ nodes: hosts.split(',').map(host => `https://${host.trim()}`), auth: { username, password } })
	const index = VideoDocument.indexName
	try {
		if (!await client.indices.exists({ index })) {
			console.info(index, '视频索引尚未建立，无需清理')
			return
		}
		await client.indices.refresh({ index })
		const result = await client.updateByQuery({ index, refresh: true, script: {
			source: `if (ctx._source.containsKey('videoTagList') || ctx._source.containsKey('videoTags') || ctx._source.containsKey('videoCategory')) {
				ctx._source.remove('videoTagList');
				ctx._source.remove('videoTags');
				ctx._source.remove('videoCategory');
			} else { ctx.op = 'noop'; }`,
		} })
		if (result.timed_out || result.version_conflicts || result.failures?.length) {
			throw new Error(`${index} 未完成清理，请保持视频写入暂停并重跑 --search`)
		}
		console.info(index, '本次清除标签或分区的搜索文档数', result.updated)
	} finally {
		await client.close()
	}
}

/**
 * 根据部署命令核对封面或执行本次 MongoDB 迁移。
 * @param mode 可选的封面清单或开发环境重建参数
 */
async function migrateMongoDB(mode) {
	if (mode === '--reset-dev-video-data' && !['dev', 'stg'].includes(process.env.SERVER_ENV)) {
		throw new Error('仅 SERVER_ENV 为 dev 或 stg 时允许重建开发环境的视频数据')
	}
	const uri = process.env.COMMENT_VOTE_MIGRATION_URI
	const database = process.env.MONGODB_NAME
	if (!uri || !database || ['admin', 'local', 'config'].includes(database)) {
		throw new Error('请设置 COMMENT_VOTE_MIGRATION_URI 和业务数据库 MONGODB_NAME')
	}
	const client = new mongoose.mongo.MongoClient(uri, { readPreference: 'primary', writeConcern: { w: 'majority' } })
	try {
		await client.connect()
		const db = client.db(database)
		if (mode === '--list-feed-group-covers') {
			console.info(database, '待迁移的动态分组封面引用数', await migrateFeedGroupCovers(db, true))
			return
		}
		const conflictingAccount = await db.collection('user-auths').findOne(
			{ roles: { $eq: 'blocked', $elemMatch: { $ne: 'blocked' } } },
			{ projection: { _id: 0, uid: 1 } },
		)
		if (conflictingAccount) {
			throw new Error(`UID ${conflictingAccount.uid} 的 blocked 角色与其他角色共存，请核对并修正后重跑`)
		}
		console.info(database, '本次改名的管理员删除视频权限', await migrateAdminDeleteVideoPermission(db))
		console.info(database, '本次迁移的动态分组封面引用数', await migrateFeedGroupCovers(db))
		console.info(database, '本次回填创建者和成员 UID 的动态分组数', await migrateFeedGroupUids(db))
		console.info(database, '本次追加动态分组封面权限的角色数', await migrateFeedGroupCoverPermissions(db))
		console.info(database, '本次清理的动态分组审核数据', await removeFeedGroupReview(db))
		console.info(database, '本次追加的评论赞踩授权数', await migrateCommentVotePermissions(db))
		const commentsChanged = await migrateCommentVotes(db)
		console.info(database, commentsChanged ? '评论赞踩记录迁移完成' : '评论赞踩记录已迁移')
		console.info(database, '本次移除旧计数字段的评论及已删除评论数', await removeCommentVoteRecountFields(db))
		console.info(database, '本次替换旧用户名数量', await migratePrivateUsernames(db))
		console.info(database, '本次补齐校验计数日期的邮箱验证码记录数', await migrateEmailVerifierAttemptDates(db))
		console.info(database, '本次改为仅保存标签 ID 的视频及归档视频数', await migrateVideoTags(db))
		if (mode === '--reset-dev-video-data') {
			const reset = await resetDevVideoCollections(db)
			console.info(database, reset ? '开发环境旧视频赞踩和观看记录清理完成' : '已清理过，保留新版视频赞踩和观看记录')
		}
	} finally {
		await client.close()
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	if (process.argv.length === 2) {
		await migrateMongoDB()
	} else if (process.argv.length === 3 && ['--list-feed-group-covers', '--reset-dev-video-data'].includes(process.argv[2])) {
		await migrateMongoDB(process.argv[2])
	} else if (process.argv.length === 3 && process.argv[2] === '--search') {
		await removeIndexedVideoTagsAndCategory()
	} else {
		throw new Error('用法：node migrations/pr-119.mjs [--list-feed-group-covers | --reset-dev-video-data | --search]')
	}
}
