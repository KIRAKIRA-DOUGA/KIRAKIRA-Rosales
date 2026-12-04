import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createHash } from 'node:crypto'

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

const client = (): S3Client => {
	r2Client ??= new S3Client({
		region: 'auto',
		endpoint: requireEnvironmentVariable('VIDEO_R2_ENDPOINT'),
		credentials: {
			accessKeyId: requireEnvironmentVariable('VIDEO_R2_ACCESS_KEY_ID'),
			secretAccessKey: requireEnvironmentVariable('VIDEO_R2_SECRET_ACCESS_KEY'),
		},
	})
	return r2Client
}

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
export const createR2MultipartUpload = async ({ bucket, key, allowedPrefix }: R2ObjectLocation): Promise<string> => {
	assertR2ObjectKey(key, allowedPrefix)
	const upload = await client().send(new CreateMultipartUploadCommand({ Bucket: bucket, Key: key }))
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
export const abortR2MultipartUpload = async ({ bucket, key, allowedPrefix }: R2ObjectLocation, uploadId: string): Promise<void> => {
	assertR2ObjectKey(key, allowedPrefix)
	await client().send(new AbortMultipartUploadCommand({ Bucket: bucket, Key: key, UploadId: uploadId }))
}

/**
 * 为指定的 R2 分片签发绑定分片编号和字节数的上传 URL。
 * @param location 目标对象定位信息
 * @param uploadId R2 分片上传会话 ID
 * @param partNumber 分片编号
 * @param contentLength 分片字节数
 * @returns 短期分片上传 URL
 */
export const signR2UploadPartUrl = async ({ bucket, key, allowedPrefix }: R2ObjectLocation, uploadId: string, partNumber: number, contentLength: number): Promise<string> => {
	assertR2ObjectKey(key, allowedPrefix)
	const upload = new UploadPartCommand({ Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: contentLength })
	return getSignedUrl(client(), upload, { expiresIn: R2_UPLOAD_PART_URL_EXPIRES_SECONDS, signableHeaders: new Set(['content-length']) })
}

/**
 * 读取 R2 对象元数据。
 * @param location 目标对象定位信息
 * @returns 对象大小和不带引号的 ETag
 */
export const headR2Object = async ({ bucket, key, allowedPrefix }: R2ObjectLocation): Promise<{ size: number; etag: string }> => {
	assertR2ObjectKey(key, allowedPrefix)
	const result = await client().send(new HeadObjectCommand({ Bucket: bucket, Key: key }))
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
	const { bucket, key, allowedPrefix } = location
	assertR2ObjectKey(key, allowedPrefix)
	// R2 的分片 ETag 为 MD5，合并后的 ETag 由分片 MD5 的原始字节和分片数生成。
	const digest = createHash('md5').update(Buffer.concat(parts.map(part => Buffer.from(part.etag, 'hex')))).digest('hex')
	const expectedEtag = `${digest}-${parts.length}`
	try {
		await client().send(new CompleteMultipartUploadCommand({
			Bucket: bucket,
			Key: key,
			UploadId: uploadId,
			MultipartUpload: {
				Parts: parts.map(part => ({ PartNumber: part.partNumber, ETag: `"${part.etag}"` })),
			},
		}))
	} catch (error) {
		if (!(error instanceof Error) || error.name !== 'NoSuchUpload') {
			throw error
		}
	}
	const head = await headR2Object(location)
	if (head.size !== size || head.etag !== expectedEtag) {
		throw new Error('R2 合并对象大小或 ETag 校验失败')
	}
	return head
}

/**
 * 读取 R2 文本对象。
 * @param location 目标对象定位信息
 * @returns UTF-8 文本
 */
export const getR2ObjectText = async ({ bucket, key, allowedPrefix }: R2ObjectLocation): Promise<string> => {
	assertR2ObjectKey(key, allowedPrefix)
	const result = await client().send(new GetObjectCommand({ Bucket: bucket, Key: key }))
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
	{ bucket, key, allowedPrefix }: R2ObjectLocation,
	body: string,
	options: { contentType: string; cacheControl: string },
): Promise<void> => {
	assertR2ObjectKey(key, allowedPrefix)
	await client().send(new PutObjectCommand({
		Bucket: bucket,
		Key: key,
		Body: body,
		ContentType: options.contentType,
		CacheControl: options.cacheControl,
	}))
}
