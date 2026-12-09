import { randomUUID } from 'node:crypto'
import { Readable } from 'node:stream'
import { GetObjectCommand } from '@aws-sdk/client-s3'
import COS from 'cos-nodejs-sdk-v5'
import { ClientSession, InferSchemaType } from 'mongoose'
import { getVideoObjectStorageClient, requireEnvironmentVariable } from '../common/R2StorageTool.js'
import { findOneAndUpdateWithOperators4MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { UserInfoSchema } from '../dbPool/schema/UserSchema.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'
import { logging } from './loggingService.js'

const MAX_COVER_SOURCE_BYTES = 32 * 1024 ** 2
const MAX_COVER_EDGE = 1920
const COVER_RULE = `imageMogr2/auto-orient/thumbnail/${MAX_COVER_EDGE}x${MAX_COVER_EDGE}>/format/jpg/quality/88!/strip`

let coverCos: COS | undefined

const coverStorage = (): { cos: COS; region: string } => {
	const { VIDEO_COS_REGION: region, VIDEO_STS_SECRET_ID: secretId, VIDEO_STS_SECRET_KEY: secretKey } = process.env
	if (!region || !secretId || !secretKey) {
		throw new Error('未配置封面 COS 地域或凭证')
	}
	coverCos ??= new COS({ SecretId: secretId, SecretKey: secretKey, Protocol: 'https:', Timeout: 15000 })
	return { cos: coverCos, region }
}

export type ImageUsage = 'cover' | 'avatar' | 'profile-banner' | 'feed-group-cover'
type UserImageUsage = Exclude<ImageUsage, 'cover'>

/**
 * 生成暂存上传原件的 COS 对象键。
 * @param assetId 图片素材 ID
 * @param usage 图片用途
 * @returns COS 原件对象键
 */
export const imageSourceKey = (assetId: string, usage?: ImageUsage | null): string => `source/${usage ?? 'cover'}/${assetId}`

/**
 * 解析图片成品地址中的素材 ID，确保来源与用途均匹配。
 * @param value 图片地址
 * @param usage 图片用途
 * @returns 有效成品地址上的素材 ID
 */
export const getImageAssetId = (value: unknown, usage?: ImageUsage | null): string | undefined => {
	if (typeof value !== 'string') { return undefined }
	const id = value.match(/\/([a-f0-9]{32})\.jpg$/)?.[1]
	return id && imageAssetUrls(id, usage).includes(value) ? id : undefined
}

/**
 * 在更新用户资料或分组的事务中验证准备引用的图片，并与素材回收互斥。
 * @param image 新图片地址
 * @param usage 图片用途
 * @param ownerUUID 图片所属用户
 * @param session 保存引用的事务
 * @returns 空图片或当前用户可使用的 COS 成品返回 true
 */
export const protectUserImage = async (image: unknown, usage: UserImageUsage, ownerUUID: string, session: ClientSession): Promise<boolean> => {
	if (image === undefined || image === '') { return true }
	const assetId = getImageAssetId(image, usage)
	if (!assetId) { return false }
	const { schemaInstance, collectionName } = VideoAssetSchema
	type Asset = InferSchemaType<typeof schemaInstance>
	const result = await findOneAndUpdateWithOperators4MongoDB<Asset>(
		{ assetId, ownerUUID, kind: 'cover', imageUsage: usage, state: 'ready', reclaimStartedAt: null },
		{ $set: { updatedAt: Date.now() } },
		schemaInstance, collectionName, { session, preserveError: true },
	)
	return result.success
}

/**
 * 根据用途生成 COS 图片成品对象键，历史稿件封面沿用原有目录。
 * @param assetId 图片素材 ID
 * @param usage 图片用途
 * @returns COS 成品对象键
 */
export const imageObjectKey = (assetId: string, usage?: ImageUsage | null): string => {
	const directory = !usage || usage === 'cover' ? 'covers' : usage
	return `${directory}/${assetId}.jpg`
}

// 统一图片上传后曾在 cover/ 生成稿件封面，继续识别这些引用并回收其对象版本。
const previousCoverObjectKey = (assetId: string): string => `cover/${assetId}.jpg`

/**
 * 生成 COS 图片对外访问地址。
 * @param assetId 图片素材 ID
 * @param usage 图片用途
 * @returns 图片成品 URL
 */
const verifiedOrigin = (originValue: string): string => {
	const origin = new URL(originValue)
	if (origin.protocol !== 'https:' || origin.href !== `${origin.origin}/`) {
		throw new Error('图片分发地址必须使用 HTTPS 域名')
	}
	return origin.origin
}

/**
 * 获取图片的分发地址和已保存的旧地址，用于识别引用与回收。
 * @param assetId 图片素材 ID
 * @param usage 图片用途
 * @returns 首项为分发地址，后续为兼容地址
 */
export const imageAssetUrls = (assetId: string, usage?: ImageUsage | null): [string, ...string[]] => {
	const key = imageObjectKey(assetId, usage)
	const origin = verifiedOrigin(requireEnvironmentVariable('VIDEO_MEDIA_ORIGIN'))
	const direct = `${origin}/${key}`
	const gateway = process.env.VIDEO_IMAGE_DELIVERY_ORIGIN
	if (gateway && usage === 'avatar') {
		return [`${verifiedOrigin(gateway)}/media/image/${key}`, direct]
	}
	if (usage === 'cover') {
		return [direct, `${origin}/${previousCoverObjectKey(assetId)}`]
	}
	return [direct]
}

/**
 * 生成当前供客户端使用的图片地址。
 * @param assetId 图片素材 ID
 * @param usage 图片用途
 * @returns 配置的图片分发地址
 */
export const imageAssetUrl = (assetId: string, usage?: ImageUsage | null): string => imageAssetUrls(assetId, usage)[0]

/**
 * 从私有 COS 桶读取已绑定资料的头像，或允许上传者预览自己的头像。
 * @param filename 请求路径中的 JPEG 文件名
 * @param isOwner 验证当前会话是否属于上传者
 * @returns 头像图片流、长度和可缓存状态，未授权或不存在时返回 undefined
 */
export const readAvatar = async (
	filename: unknown, isOwner: (ownerUUID: string) => Promise<boolean>,
): Promise<{ body: Readable; size: number; published: boolean } | undefined> => {
	if (typeof filename !== 'string') {
		return undefined
	}
	const assetId = /^([a-f0-9]{32})\.jpg$/.exec(filename)?.[1]
	if (!assetId || !process.env.VIDEO_IMAGE_DELIVERY_ORIGIN) {
		return undefined
	}
	const bucket = requireEnvironmentVariable('VIDEO_COS_BUCKET')
	const { schemaInstance, collectionName } = VideoAssetSchema
	const assets = await selectDataFromMongoDB(
		{ assetId, kind: 'cover', imageUsage: 'avatar', state: 'ready', bucket, reclaimStartedAt: null },
		{ ownerUUID: 1 }, schemaInstance, collectionName, { readPreference: 'primary', preserveError: true },
	)
	const asset = assets.result?.[0]
	if (!assets.success || !asset?.ownerUUID) {
		return undefined
	}
	const owners = await selectDataFromMongoDB(
		{ UUID: asset.ownerUUID, avatar: { $in: imageAssetUrls(assetId, 'avatar') } },
		{ UUID: 1 }, UserInfoSchema.schemaInstance, UserInfoSchema.collectionName, { readPreference: 'primary', preserveError: true },
	)
	const published = Boolean(owners.success && owners.result?.length)
	if (!published && !await isOwner(asset.ownerUUID)) {
		return undefined
	}
	try {
		const { Body, ContentType, ContentLength } = await getVideoObjectStorageClient('cos').send(
			new GetObjectCommand({ Bucket: bucket, Key: imageObjectKey(assetId, 'avatar') }),
		)
		if (!(Body instanceof Readable)) {
			throw new Error('COS 未返回图片流')
		}
		if (ContentType !== 'image/jpeg' || !ContentLength || ContentLength > MAX_COVER_SOURCE_BYTES) {
			Body.destroy()
			throw new Error('COS 图片成品格式或大小无效')
		}
		return { body: Body, size: ContentLength, published }
	} catch (error) {
		if (error instanceof Error && (error.name === 'NoSuchKey' || error.name === 'NotFound')) {
			return undefined
		}
		throw error
	}
}

const assertSourceVersion = (versionId: string): void => {
	if (!versionId || versionId === 'null') {
		throw new Error('封面原件缺少可固定的 COS 版本')
	}
}

const readPositiveInteger = (value: unknown): number | undefined => {
	const parsedValue = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
	return typeof parsedValue === 'number' && Number.isSafeInteger(parsedValue) && parsedValue > 0 ? parsedValue : undefined
}

const readObject = (value: unknown): Record<string, unknown> | undefined =>
	value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined

const runCoverCosRequest = async <Result>(operation: string, request: () => Promise<Result>): Promise<Result> => {
	try {
		return await request()
	} catch (error) {
		// SDK 错误可以包含请求详情，只保留状态码和格式受限的错误码、请求 ID 供排查。
		const providerError = readObject(error)
		const statusCode = readPositiveInteger(providerError?.statusCode)
		const code = typeof providerError?.code === 'string' && /^[a-z\d_]{1,64}$/i.test(providerError.code) ? providerError.code : undefined
		const requestId = typeof providerError?.RequestId === 'string' && /^[a-z\d+/=_-]{1,128}$/i.test(providerError.RequestId) ? providerError.RequestId : undefined
		const details = [statusCode, code, requestId].filter(item => item !== undefined).join(' ')
		throw Object.assign(new Error(details ? `${operation}失败（${details}）` : `${operation}失败`), { statusCode })
	}
}

// 数据万象 XML 可能保留引号前的反斜杠，COS HEAD 返回的是普通引号。
const normalizeEtag = (value: string): string => value.replace(/^\\?"|\\?"$/g, '')

const getPublishedCoverSize = (object: COS.HeadObjectResult): number | undefined =>
	object.headers?.['content-type'] === 'image/jpeg' ? readPositiveInteger(object.headers['content-length']) : undefined

/**
 * 验证指定版本的封面原件存在且符合数据万象处理大小限制。
 * @param bucket 封面 COS 桶名
 * @param key 封面原件对象键
 * @param versionId 上传时返回的原件版本
 * @returns 指定版本与 COS 元信息一致时完成，查询或校验失败时抛出错误
 */
export const getCoverSourceVersion = async (bucket: string, key: string, versionId: string): Promise<void> => {
	assertSourceVersion(versionId)
	const { cos, region } = coverStorage()
	// COS SDK 3.0.0 的 HEAD 和 DELETE 支持按版本操作，声明文件尚未列出 VersionId 入参。
	const target: COS.HeadObjectParams & { VersionId: string } = { Bucket: bucket, Region: region, Key: key, VersionId: versionId }
	const source = await runCoverCosRequest('查询 COS 封面原件', () => cos.headObject(target))
	const size = readPositiveInteger(source.headers?.['content-length'])
	if (source.VersionId !== versionId || !size || size > MAX_COVER_SOURCE_BYTES) {
		throw new Error('封面原件版本或大小校验失败')
	}
}

/**
 * 从 COS 源站判断公开路径下是否已有非空 JPEG 成品。
 * @param bucket 封面 COS 桶名
 * @param assetId 封面素材 ID
 * @param usage 图片用途
 * @returns 成品存在且格式、大小有效时为 true，其他查询错误继续抛出
 */
export const hasPublishedCover = async (bucket: string, assetId: string, usage?: ImageUsage | null): Promise<boolean> => {
	const { cos, region } = coverStorage()
	try {
		const object = await runCoverCosRequest('查询 COS 封面成品', () => cos.headObject({ Bucket: bucket, Region: region, Key: imageObjectKey(assetId, usage) }))
		return getPublishedCoverSize(object) !== undefined
	} catch (error) {
		if (readObject(error)?.statusCode === 404) {
			return false
		}
		throw error
	}
}

/**
 * 将指定版本的原件交由腾讯云数据万象生成公开 JPEG，并在源站核对成品。
 * @param bucket 封面原件与成品所在的 COS 桶名
 * @param objectKey 封面原件对象键
 * @param assetId 封面素材 ID
 * @param sourceVersion 已绑定的原件版本
 * @param usage 图片用途
 * @returns 成品生成且通过校验时完成，复制、转换或核对失败时抛出错误
 */
export const publishCover = async (bucket: string, objectKey: string, assetId: string, sourceVersion: string, usage?: ImageUsage | null): Promise<void> => {
	assertSourceVersion(sourceVersion)
	const { cos, region } = coverStorage()
	const protectedCopy = { Bucket: bucket, Region: region, Key: `source/cover-processing/${assetId}/${randomUUID()}` }
	const outputKey = imageObjectKey(assetId, usage)
	let copyVersion: string | undefined

	try {
		// 数据万象同步转换按对象键取原件。先按版本复制到只有服务端可写的唯一键，避免处理到后续上传的版本。
		const encodedKey = objectKey.split('/').map(encodeURIComponent).join('/')
		const copy = await runCoverCosRequest('复制 COS 封面原件', () => cos.putObjectCopy({
			...protectedCopy,
			CopySource: `${bucket}.cos.${region}.myqcloud.com/${encodedKey}?versionId=${encodeURIComponent(sourceVersion)}`,
		}))
		copyVersion = copy.VersionId
		if (copy.headers?.['x-cos-copy-source-version-id'] !== sourceVersion || !copyVersion || !copy.ETag) {
			throw new Error('COS 未确认封面原件按版本复制')
		}

		const result = await runCoverCosRequest('数据万象生成封面', () => cos.request({
			...protectedCopy,
			Method: 'POST',
			Action: 'image_process',
			Headers: { 'Pic-Operations': JSON.stringify({ rules: [{ fileid: `/${outputKey}`, rule: COVER_RULE }] }) },
		}))
		const output = readObject(readObject(readObject(result.UploadResult)?.ProcessResults)?.Object)
		const size = readPositiveInteger(output?.Size)
		const width = readPositiveInteger(output?.Width)
		const height = readPositiveInteger(output?.Height)
		if (
			(output?.Key !== outputKey && output?.Key !== `/${outputKey}`) ||
			typeof output.Format !== 'string' || !/^jpe?g$/i.test(output.Format) ||
			!size || !width || width > MAX_COVER_EDGE || !height || height > MAX_COVER_EDGE ||
			typeof output.ETag !== 'string' || !normalizeEtag(output.ETag)
		) {
			throw new Error('数据万象未返回有效的封面 JPEG 成品')
		}

		const object = await runCoverCosRequest('核对 COS 封面成品', () => cos.headObject({ Bucket: bucket, Region: region, Key: outputKey }))
		if (getPublishedCoverSize(object) !== size || normalizeEtag(object.ETag) !== normalizeEtag(output.ETag)) {
			throw new Error('COS 封面成品与数据万象处理结果不一致')
		}
	} finally {
		// 按复制返回的版本删除，避免版本桶只写入删除标记而继续保留该副本。
		if (copyVersion) {
			const temporaryVersion: COS.DeleteObjectParams & { VersionId: string } = { ...protectedCopy, VersionId: copyVersion }
			await runCoverCosRequest('清理 COS 封面临时版本', () => cos.deleteObject(temporaryVersion)).catch(error => {
				logging('WARN', '清理 COS 封面临时版本失败', undefined, { assetId, reason: error instanceof Error ? error.message : '未知错误' }, { recordingLogs: false })
			})
		}
	}
}

/**
 * 回收完整封面素材的原件和成品版本，包括对象删除标记。
 * @param bucket MongoDB 记录的封面桶
 * @param objectKey MongoDB 记录的封面原件键
 * @param assetId 封面素材标识
 * @param usage 图片用途
 * @returns 已清理原件及成品对象键的所有版本
 */
export const reclaimCoverAsset = async (bucket: string, objectKey: string, assetId: string, usage?: ImageUsage | null): Promise<void> => {
	if (!/^[a-f0-9]{32}$/.test(assetId) || bucket !== process.env.VIDEO_COS_BUCKET || objectKey !== imageSourceKey(assetId, usage)) {
		throw new Error('待回收 COS 封面的桶或对象键不匹配')
	}
	const { cos, region } = coverStorage()
	const target = { Bucket: bucket, Region: region }
	while (true) {
		const page = await runCoverCosRequest('查询待回收 COS 封面上传', () => cos.multipartList({
			...target, Prefix: objectKey, Delimiter: '',
		}))
		const uploads = (page.Upload ?? []).filter(upload => upload.Key === objectKey)
		for (const upload of uploads) {
			try {
				await runCoverCosRequest('取消 COS 封面分片上传', () => cos.multipartAbort({ ...target, Key: objectKey, UploadId: upload.UploadId }))
			} catch (error) {
				if (readObject(error)?.statusCode !== 404) {
					throw error
				}
			}
		}
		if (page.IsTruncated !== 'true' || !uploads.length) {
			break
		}
	}
	const outputKeys = [imageObjectKey(assetId, usage)]
	if (usage === 'cover') {
		outputKeys.push(previousCoverObjectKey(assetId))
	}
	for (const key of [objectKey, ...outputKeys]) {
		while (true) {
			const page = await runCoverCosRequest('查询待回收 COS 封面版本', () => cos.listObjectVersions({
				...target, Prefix: key,
			}))
			const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])].filter(entry => entry.Key === key)
			for (const entry of entries) {
				const reference = { ...target, Key: key, VersionId: entry.VersionId || 'null' }
				try {
					await runCoverCosRequest('删除 COS 封面对象版本', () => cos.deleteObject(reference))
				} catch (error) {
					if (readObject(error)?.statusCode !== 404) {
						throw error
					}
				}
			}
			if (page.IsTruncated !== 'true' || !entries.length) {
				break
			}
		}
	}
}
