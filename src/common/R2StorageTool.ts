import {
	AbortMultipartUploadCommand,
	CompleteMultipartUploadCommand,
	CreateMultipartUploadCommand,
	DeleteObjectCommand,
	DeleteObjectsCommand,
	GetObjectCommand,
	HeadObjectCommand,
	ListMultipartUploadsCommand,
	ListObjectsV2Command,
	ListObjectVersionsCommand,
	ListPartsCommand,
	PutObjectCommand,
	S3Client,
	UploadPartCommand,
} from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createHash, createHmac } from 'node:crypto'
import { VIDEO_TIERS, VideoTierName } from './VideoTier.js'

/** R2 分片上传中单个分片的编号与 ETag */
export type R2UploadPart = {
	/** 分片编号，从 1 开始 */
	partNumber: number;
	/** 不带引号的十六进制分片 ETag */
	etag: string;
}

/** R2 对象定位信息，前缀用于在每次访问前校验对象键 */
export type R2ObjectLocation = {
	/** R2 桶名 */
	bucket: string;
	/** 对象键 */
	key: string;
	/** 对象键必须使用的前缀，例如 `source/` */
	allowedPrefix: string;
	/** 省略时读取旧版 R2 素材。 */
	storageProvider?: 'cos' | 'r2' | null;
}

const R2_UPLOAD_PART_URL_EXPIRES_SECONDS = 1800

/**
 * 读取必填环境变量
 * @param name 环境变量名
 * @returns 环境变量值
 */
export const requireEnvironmentVariable = (name: string): string => {
	const value = process.env[name] || ''
	if (!value) {
		throw new Error(`未配置 ${name}`)
	}
	return value
}

let r2Client: S3Client | undefined
let cosClient: S3Client | undefined

const client = (storageProvider?: R2ObjectLocation['storageProvider']): S3Client => {
	if (storageProvider === 'cos') {
		const region = requireEnvironmentVariable('VIDEO_COS_REGION')
		cosClient ??= new S3Client({
			region,
			endpoint: `https://cos.${region}.myqcloud.com`,
			forcePathStyle: false,
			credentials: {
				accessKeyId: requireEnvironmentVariable('VIDEO_STS_SECRET_ID'),
				secretAccessKey: requireEnvironmentVariable('VIDEO_STS_SECRET_KEY'),
			},
			requestChecksumCalculation: 'WHEN_REQUIRED',
			responseChecksumValidation: 'WHEN_REQUIRED',
			requestHandler: { connectionTimeout: 8_000 },
		})
		return cosClient
	}
	r2Client ??= new S3Client({
		region: 'auto',
		endpoint: requireEnvironmentVariable('VIDEO_R2_ENDPOINT'),
		credentials: {
			accessKeyId: requireEnvironmentVariable('VIDEO_R2_ACCESS_KEY_ID'),
			secretAccessKey: requireEnvironmentVariable('VIDEO_R2_SECRET_ACCESS_KEY'),
		},
		requestHandler: {
			connectionTimeout: 8_000,
			httpsAgent: {
				autoSelectFamily: true,
				autoSelectFamilyAttemptTimeout: 2_000,
			},
		},
	})
	return r2Client
}

/**
 * 获取视频迁移使用的对象存储客户端。
 * @param storageProvider 视频素材所在的存储
 * @returns 对应存储的 S3 客户端
 */
export const getVideoObjectStorageClient = (storageProvider: 'r2' | 'cos'): S3Client => client(storageProvider)

/**
 * 校验 R2 对象键的前缀与路径片段，拒绝路径穿越和空片段
 * @param key 对象键
 * @param allowedPrefix 对象键必须使用的前缀
 * @returns 校验通过时无返回值，失败时抛出错误
 */
export const assertR2ObjectKey = (key: string, allowedPrefix: string): void => {
	if (!key.startsWith(allowedPrefix) || key.includes('..') || key.includes('\\') || key.split('/').some(part => !part)) {
		throw new Error('R2 对象键无效')
	}
}

/**
 * 创建 R2 分片上传会话。
 * @param location 目标对象定位信息
 * @returns R2 分片上传会话 ID
 */
export const createR2MultipartUpload = async ({ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation): Promise<string> => {
	assertR2ObjectKey(key, allowedPrefix)
	const command = new CreateMultipartUploadCommand({ Bucket: bucket, Key: key })
	// 创建会话没有幂等键。R2 可能已收到请求但响应丢失，因此只在用户重试时再次创建。
	command.middlewareStack.add(next => args => next(args), {
		name: 'retryMiddleware', step: 'finalizeRequest', priority: 'high', override: true,
	})
	const upload = await client(storageProvider).send(command)
	if (!upload.UploadId) {
		throw new Error('R2 未返回分片上传会话 ID')
	}
	return upload.UploadId
}

/**
 * 取消未完成的 R2 分片上传会话。
 * @param location 目标对象定位信息
 * @param uploadId R2 分片上传会话 ID
 * @returns 取消操作的结果
 */
export const abortR2MultipartUpload = async ({ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation, uploadId: string): Promise<void> => {
	assertR2ObjectKey(key, allowedPrefix)
	await client(storageProvider).send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
}

const abortMissingSafe = async (bucket: string, key: string, allowedPrefix: string, uploadId: string, storageProvider?: R2ObjectLocation['storageProvider']): Promise<void> => {
	try {
		await abortR2MultipartUpload({ bucket, key, allowedPrefix, storageProvider }, uploadId)
	} catch (error) {
		if (!(error instanceof Error) || error.name !== 'NoSuchUpload') {
			throw error
		}
	}
}

/**
 * 删除已退役上传代次的原片、已上传分片和 DASH 对象。
 * @param assetId 32 位素材标识
 * @param uploadId 32 位上传代次标识
 * @param sourceBucket MongoDB 记录的原片桶
 * @param sourceKey MongoDB 记录的原片对象键
 * @param multipartUploadId 未完成的分片上传会话
 * @param storageProvider 素材所在的对象存储
 * @returns 对象已删除或已经不存在
 */
export const reclaimR2VideoUpload = async (
	assetId: string, uploadId: string, sourceBucket: string, sourceKey: string, multipartUploadId?: string | null, storageProvider?: R2ObjectLocation['storageProvider'],
): Promise<void> => {
	const allowedId = /^[a-f0-9]{32}$/
	const cos = storageProvider === 'cos'
	const configuredSource = requireEnvironmentVariable(cos ? 'VIDEO_COS_BUCKET' : 'VIDEO_R2_SOURCE_BUCKET')
	const dash = cos ? configuredSource : requireEnvironmentVariable('VIDEO_R2_DASH_BUCKET')
	const expectedSource = sourceKey === `source/${assetId}/${uploadId}/input` || (cos && sourceKey === `source/video/${assetId}`)
	if (!allowedId.test(assetId) || !allowedId.test(uploadId) || configuredSource !== sourceBucket || (!cos && dash === sourceBucket)
		|| !expectedSource) {
		throw new Error('待回收 R2 素材的桶、对象键或上传代次不匹配')
	}
	if (multipartUploadId) {
		await abortMissingSafe(sourceBucket, sourceKey, 'source/', multipartUploadId, storageProvider)
	}
	await deleteDashPrefix(dash, `dash/${assetId}/${uploadId}/`, storageProvider)
	if (cos) {
		await deleteCosVideoVersions(sourceBucket, sourceKey, true)
	} else {
		await client().send(new DeleteObjectCommand({ Bucket: sourceBucket, Key: sourceKey }))
	}
}

const deleteDashPrefix = async (bucket: string, prefix: string, storageProvider?: R2ObjectLocation['storageProvider']): Promise<void> => {
	const storage = client(storageProvider)
	let previousUploads: string | undefined
	while (true) {
		const page = await storage.send(new ListMultipartUploadsCommand({ Bucket: bucket, Prefix: prefix, MaxUploads: 1000 }))
		const uploads = page.Uploads ?? []
		const signature = JSON.stringify(uploads.map(upload => [upload.Key, upload.UploadId]))
		if (page.IsTruncated && (!uploads.length || signature === previousUploads)) {
			throw new Error('R2 DASH 分片列表没有推进')
		}
		for (const { Key, UploadId } of uploads) {
			if (!Key || !UploadId) {
				throw new Error('R2 返回的待取消分片缺少对象键或会话 ID')
			}
			assertR2ObjectKey(Key, prefix)
			await abortMissingSafe(bucket, Key, prefix, UploadId, storageProvider)
		}
		if (!page.IsTruncated) {
			break
		}
		previousUploads = signature
	}
	if (storageProvider === 'cos') {
		await deleteCosVideoVersions(bucket, prefix)
		return
	}
	let previousKeys: string | undefined
	while (true) {
		const page = await storage.send(new ListObjectsV2Command({
			Bucket: bucket, Prefix: prefix, MaxKeys: 1000,
		}))
		const keys = (page.Contents ?? []).map(object => {
			if (!object.Key) {
				throw new Error('R2 返回的待回收对象缺少键')
			}
			assertR2ObjectKey(object.Key, prefix)
			return { Key: object.Key }
		})
		const signature = JSON.stringify(keys.map(key => key.Key))
		if (page.IsTruncated && (!keys.length || signature === previousKeys)) {
			throw new Error('R2 DASH 对象列表没有推进')
		}
		if (keys.length) {
			const result = await storage.send(new DeleteObjectsCommand({
				Bucket: bucket, Delete: { Objects: keys, Quiet: true },
			}))
			if (result.Errors?.length) {
				throw new Error('R2 未能删除部分 DASH 对象')
			}
		}
		if (!page.IsTruncated) {
			break
		}
		previousKeys = signature
	}
}

/** 删除同一上传代次和档位下的旧租约产物。
 * @param assetId 素材 ID
 * @param uploadId 上传代次 ID
 * @param tier 转码档位
 * @param leaseId 刚提交结果的租约 ID
 * @param storageProvider 素材所在的存储
 * @param isCurrent 检查结果所属租约仍是当前租约
 * @returns 旧租约对象和未完成分片已清理
 */
export const reclaimSupersededDashLeases = async (
	assetId: string, uploadId: string, tier: VideoTierName, leaseId: string, storageProvider: R2ObjectLocation['storageProvider'], isCurrent: () => Promise<boolean>,
): Promise<void> => {
	const allowedId = /^[a-f0-9]{32}$/
	if (![assetId, uploadId, leaseId].every(id => allowedId.test(id)) || !VIDEO_TIERS.includes(tier)) {
		throw new Error('待清理的 DASH 租约前缀无效')
	}
	const bucket = requireEnvironmentVariable(storageProvider === 'cos' ? 'VIDEO_COS_BUCKET' : 'VIDEO_R2_DASH_BUCKET')
	const storage = client(storageProvider)
	const prefix = `dash/${assetId}/${uploadId}/${tier}/`
	const currentPrefix = `${prefix}${leaseId}/`
	const oldPrefixes = new Set<string>()
	const rememberPrefix = ({ Prefix: candidate }: { Prefix?: string }) => {
		if (candidate && candidate !== currentPrefix && candidate.startsWith(prefix) && /^[a-f0-9]{32}\/$/.test(candidate.slice(prefix.length))) {
			oldPrefixes.add(candidate)
		}
	}
	if (storageProvider === 'cos') {
		let keyMarker: string | undefined
		let versionMarker: string | undefined
		while (true) {
			const page = await storage.send(new ListObjectVersionsCommand({
				Bucket: bucket, Prefix: prefix, Delimiter: '/', KeyMarker: keyMarker, VersionIdMarker: versionMarker,
			}))
			page.CommonPrefixes?.forEach(rememberPrefix)
			if (!page.IsTruncated) { break }
			if (!page.NextKeyMarker || (page.NextKeyMarker === keyMarker && page.NextVersionIdMarker === versionMarker)) {
				throw new Error('DASH 租约对象版本列表没有推进')
			}
			keyMarker = page.NextKeyMarker
			versionMarker = page.NextVersionIdMarker
		}
	} else {
		let continuation: string | undefined
		while (true) {
			const page = await storage.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, Delimiter: '/', ContinuationToken: continuation }))
			page.CommonPrefixes?.forEach(rememberPrefix)
			if (!page.IsTruncated) { break }
			if (!page.NextContinuationToken || page.NextContinuationToken === continuation) {
				throw new Error('DASH 租约对象列表没有推进')
			}
			continuation = page.NextContinuationToken
		}
	}
	let keyMarker: string | undefined
	let uploadMarker: string | undefined
	while (true) {
		const page = await storage.send(new ListMultipartUploadsCommand({
			Bucket: bucket, Prefix: prefix, Delimiter: '/', KeyMarker: keyMarker, UploadIdMarker: uploadMarker,
		}))
		page.CommonPrefixes?.forEach(rememberPrefix)
		if (!page.IsTruncated) { break }
		if (!page.NextKeyMarker || (page.NextKeyMarker === keyMarker && page.NextUploadIdMarker === uploadMarker)) {
			throw new Error('DASH 租约分片列表没有推进')
		}
		keyMarker = page.NextKeyMarker
		uploadMarker = page.NextUploadIdMarker
	}
	for (const oldPrefix of oldPrefixes) {
		// 列表中若已出现新领取的租约，其入库发生在列表查询前，必须先检查当前结果的租约。
		if (!await isCurrent()) { return }
		await deleteDashPrefix(bucket, oldPrefix, storageProvider)
	}
}

const deleteCosVideoVersions = async (bucket: string, prefix: string, exact = false): Promise<void> => {
	const cos = client('cos')
	let previousPage: string | undefined
	while (true) {
		const page = await cos.send(new ListObjectVersionsCommand({ Bucket: bucket, Prefix: prefix }))
		const entries = [...(page.Versions ?? []), ...(page.DeleteMarkers ?? [])]
		const signature = JSON.stringify(entries.map(entry => [entry.Key, entry.VersionId]))
		if (page.IsTruncated && (!entries.length || signature === previousPage)) {
			throw new Error('COS 对象版本列表没有推进')
		}
		for (const { Key, VersionId } of entries) {
			if (!Key || !VersionId || !Key.startsWith(prefix)) { throw new Error('COS 返回了无效的对象版本') }
			if (!exact || Key === prefix) {
				await cos.send(new DeleteObjectCommand({ Bucket: bucket, Key, VersionId }))
			}
		}
		if (!page.IsTruncated) { return }
		previousPage = signature
	}
}

/** R2 分片上传会话已不存在或已经结束。 */
export class R2UploadSessionExpiredError extends Error {}

/**
 * 分页读取 R2 中已上传的分片。会话不存在时抛出 R2UploadSessionExpiredError。
 * @param location 目标对象定位信息
 * @param uploadId R2 分片上传会话 ID
 * @returns 已上传分片的编号和 ETag
 */
export const listR2UploadedParts = async ({ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation, uploadId: string): Promise<R2UploadPart[]> => {
	assertR2ObjectKey(key, allowedPrefix)
	const parts: R2UploadPart[] = []
	let marker: string | undefined
	try {
		while (true) {
			const result = await client(storageProvider).send(new ListPartsCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumberMarker: marker }))
			for (const { PartNumber, ETag } of result.Parts ?? []) {
				const etag = ETag?.replace(/^"(.*)"$/, '$1').toLowerCase()
				if (typeof PartNumber !== 'number' || !Number.isSafeInteger(PartNumber) || PartNumber < 1 || !etag || !/^[a-f0-9]{32}$/.test(etag)) {
					throw new Error('R2 返回的分片元数据无效')
				}
				parts.push({ partNumber: PartNumber, etag })
			}
			if (!result.IsTruncated) {
				return parts
			}
			if (!result.NextPartNumberMarker || result.NextPartNumberMarker === marker) {
				throw new Error('R2 未返回后续分片页码')
			}
			marker = result.NextPartNumberMarker
		}
	} catch (error) {
		if (error instanceof Error && error.name === 'NoSuchUpload') {
			throw new R2UploadSessionExpiredError('R2 分片上传会话已失效', { cause: error })
		}
		throw error
	}
}

/**
 * 为指定的 R2 分片签发绑定分片编号和字节数的上传 URL。
 * @param location 目标对象定位信息
 * @param uploadId R2 分片上传会话 ID
 * @param partNumber 分片编号
 * @param contentLength 分片字节数
 * @returns 短期分片上传 URL
 */
export const signR2UploadPartUrl = async ({ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation, uploadId: string, partNumber: number, contentLength: number): Promise<string> => {
	assertR2ObjectKey(key, allowedPrefix)
	const upload = new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: contentLength })
	return getSignedUrl(client(storageProvider), upload, { expiresIn: R2_UPLOAD_PART_URL_EXPIRES_SECONDS, signableHeaders: new Set(['content-length']) })
}

/**
 * 读取 R2 对象元数据。
 * @param location 目标对象定位信息
 * @returns 对象大小和不带引号的 ETag
 */
export const headR2Object = async ({ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation): Promise<{ size: number; etag: string }> => {
	assertR2ObjectKey(key, allowedPrefix)
	const result = await client(storageProvider).send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
	const size = Number(result.ContentLength)
	const etag = (result.ETag || '').replace(/^"|"$/g, '')
	if (!Number.isSafeInteger(size) || size <= 0 || !etag) {
		throw new Error('R2 对象元数据无效')
	}
	return { size, etag }
}

/**
 * 合并 R2 分片并复读对象元数据，兼容合并已成功但确认请求中断后的重试。
 * @param location 目标对象定位信息
 * @param uploadId R2 分片上传会话 ID
 * @param parts 按编号排列的分片及其 ETag
 * @param size 对象预期总字节数
 * @returns 已合并对象的大小和 ETag
 */
export const completeR2MultipartUpload = async (
	location: R2ObjectLocation,
	uploadId: string,
	parts: R2UploadPart[],
	size: number,
): Promise<{ size: number; etag: string }> => {
	const { bucket, key, allowedPrefix, storageProvider } = location
	assertR2ObjectKey(key, allowedPrefix)
	// R2 的分片 ETag 为 MD5，合并后的 ETag 由分片 MD5 的原始字节和分片数生成。
	const digest = createHash('md5').update(Buffer.concat(parts.map(part => Buffer.from(part.etag, 'hex')))).digest('hex')
	let expectedEtag = storageProvider === 'cos' ? undefined : `${digest}-${parts.length}`
	try {
		const completed = await client(storageProvider).send(new CompleteMultipartUploadCommand({
			Bucket: bucket,
			Key: key,
			UploadId: uploadId,
			MultipartUpload: {
				Parts: parts.map(part => ({ PartNumber: part.partNumber, ETag: `"${part.etag}"` })),
			},
		}))
		if (storageProvider === 'cos') {
			expectedEtag = completed.ETag?.replace(/^"|"$/g, '')
			if (!expectedEtag) { throw new Error('COS 未返回合并对象 ETag') }
		}
	} catch (error) {
		if (!(error instanceof Error) || error.name !== 'NoSuchUpload') {
			throw error
		}
	}
	const head = await headR2Object(location)
	// COS 的合并 ETag 由服务生成。会话已完成时，唯一原片键下的对象就是上次成功合并的结果。
	if (head.size !== size || (expectedEtag && head.etag !== expectedEtag)) {
		throw new Error('R2 合并对象大小或 ETag 校验失败')
	}
	return head
}

/** R2 临时凭证，可直接用作 S3 客户端的 access key、secret key 与 session token */
export type R2TemporaryCredentials = {
	/** 访问密钥 ID（沿用父凭证的 ID） */
	accessKeyId: string;
	/** 由签名后的 JWT 派生出的临时私钥 */
	secretAccessKey: string;
	/** 随每个请求发送的 X-Amz-Security-Token */
	sessionToken: string;
	/** 过期时间（Unix epoch 毫秒） */
	expiresAt: number;
}

/** R2 临时凭证的授权范围 */
export type R2TemporaryCredentialScope = {
	/** 唯一可访问的桶 */
	bucket: string;
	/** 允许的 S3 操作，例如 GetObject、PutObject */
	actions: string[];
	/** 允许访问的对象键前缀 */
	prefixPaths?: string[];
	/** 允许访问的精确对象键 */
	objectPaths?: string[];
	/** 有效期（秒） */
	ttlSeconds: number;
}

const base64Url = (value: Buffer | string): string => Buffer.from(value).toString('base64url')

/**
 * 用父 R2 凭证在本地签发绑定桶、操作和路径的短期 S3 凭证，无需调用 Cloudflare API。
 * 签名格式遵循 Cloudflare R2 Temporary credentials 的本地签发方式：以父私钥 HS256 签 JWT，
 * 临时私钥为 JWT 的 SHA-256 十六进制摘要，session token 为 base64("jwt/" + JWT)。
 * @param scope 桶、操作、路径与有效期
 * @returns 只在 scope 内有效的临时凭证
 */
export const createR2TemporaryCredentials = (scope: R2TemporaryCredentialScope): R2TemporaryCredentials => {
	const endpoint = new URL(requireEnvironmentVariable('VIDEO_R2_ENDPOINT'))
	const accountId = endpoint.hostname.split('.')[0]
	const parentAccessKeyId = requireEnvironmentVariable('VIDEO_R2_ACCESS_KEY_ID')
	const parentSecretAccessKey = requireEnvironmentVariable('VIDEO_R2_SECRET_ACCESS_KEY')
	if (!scope.actions.length || !Number.isSafeInteger(scope.ttlSeconds) || scope.ttlSeconds < 60 || scope.ttlSeconds > 43_200) {
		throw new Error('R2 临时凭证范围无效')
	}
	for (const key of [...(scope.prefixPaths ?? []), ...(scope.objectPaths ?? [])]) {
		if (key.includes('..') || key.includes('\\') || !key) {
			throw new Error('R2 临时凭证路径无效')
		}
	}

	const issuedAt = Math.floor(Date.now() / 1000)
	const expiresAt = issuedAt + scope.ttlSeconds
	const header = base64Url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))
	const payload = base64Url(JSON.stringify({
		bucket: scope.bucket,
		actions: scope.actions,
		paths: { prefixPaths: scope.prefixPaths ?? [], objectPaths: scope.objectPaths ?? [] },
		sub: accountId,
		iss: parentAccessKeyId,
		aud: endpoint.host,
		iat: issuedAt,
		exp: expiresAt,
	}))
	const signingInput = `${header}.${payload}`
	const jwt = `${signingInput}.${createHmac('sha256', parentSecretAccessKey).update(signingInput).digest('base64url')}`
	return {
		accessKeyId: parentAccessKeyId,
		secretAccessKey: createHash('sha256').update(jwt).digest('hex'),
		sessionToken: Buffer.from(`jwt/${jwt}`).toString('base64'),
		expiresAt: expiresAt * 1000,
	}
}

/**
 * 读取 R2 文本对象。
 * @param location 目标对象定位信息
 * @returns UTF-8 文本
 */
export const getR2ObjectText = async ({ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation): Promise<string> => {
	assertR2ObjectKey(key, allowedPrefix)
	const result = await client(storageProvider).send(new GetObjectCommand({ Bucket: bucket, Key: key }))
	if (!result.Body) {
		throw new Error('R2 对象为空')
	}
	return result.Body.transformToString('utf-8')
}

/**
 * 写入 R2 文本对象。
 * @param location 目标对象定位信息
 * @param body 对象内容
 * @param options 对象的 Content-Type 与 Cache-Control
 * @returns 写入完成的 Promise
 */
export const putR2ObjectText = async (
	{ bucket, key, allowedPrefix, storageProvider }: R2ObjectLocation,
	body: string,
	options: { contentType: string; cacheControl: string },
): Promise<void> => {
	assertR2ObjectKey(key, allowedPrefix)
	await client(storageProvider).send(new PutObjectCommand({
		Bucket: bucket,
		Key: key,
		Body: body,
		ContentType: options.contentType,
		CacheControl: options.cacheControl,
	}))
}
