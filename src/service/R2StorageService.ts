import { AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client, UploadPartCommand } from '@aws-sdk/client-s3'
import { getSignedUrl } from '@aws-sdk/s3-request-presigner'
import { createHash } from 'node:crypto'
import { VideoAssetUploadPartDto } from '../controller/VideoControllerDto.js'

const MULTIPART_PART_SIZE = 16 * 1024 * 1024
const MULTIPART_MAX_BYTES = 8 * 1024 ** 3

const required = (name: string): string => {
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
		endpoint: required('VIDEO_R2_ENDPOINT'),
		credentials: {
			accessKeyId: required('VIDEO_R2_ACCESS_KEY_ID'),
			secretAccessKey: required('VIDEO_R2_SECRET_ACCESS_KEY'),
		},
	})
	return r2Client
}

const videoBuckets = (): { source: string; dash: string } => {
	const source = required('VIDEO_R2_SOURCE_BUCKET')
	const dash = required('VIDEO_R2_DASH_BUCKET')
	if (source === dash) {
		throw new Error('原片和 DASH 必须使用不同的 R2 桶')
	}
	return { source, dash }
}

/** @returns 已配置的私有原片桶 */
export const r2SourceBucket = (): string => videoBuckets().source

export const assertR2Key = (key: string, prefix: 'source/' | 'dash/'): void => {
	if (!key.startsWith(prefix) || key.includes('..') || key.includes('\\') || key.split('/').some(part => !part)) {
		throw new Error('R2 对象键无效')
	}
}

/**
 * 根据原片大小计算分片数与分片大小。
 * @param size 原片字节数
 * @returns 有效上传的分片规划
 */
export const planR2MultipartUpload = (size: unknown): { size: number; partSize: number; partCount: number } | undefined => {
	if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1 || size > MULTIPART_MAX_BYTES) {
		return undefined
	}
	return { size, partSize: MULTIPART_PART_SIZE, partCount: Math.ceil(size / MULTIPART_PART_SIZE) }
}

/**
 * 创建 R2 原片分片上传会话。
 * @param key 服务端分配的原片对象键
 * @returns R2 分片上传会话 ID
 */
export const startR2MultipartUpload = async (key: string): Promise<string> => {
	assertR2Key(key, 'source/')
	const upload = await client().send(new CreateMultipartUploadCommand({ Bucket: r2SourceBucket(), Key: key }))
	if (!upload.UploadId) {
		throw new Error('R2 未返回分片上传会话 ID')
	}
	return upload.UploadId
}

/**
 * 取消未完成的 R2 分片上传会话。
 * @param key 原片对象键
 * @param uploadId R2 分片上传会话 ID
 * @returns 取消操作的结果
 */
export const abortR2MultipartUpload = async (key: string, uploadId: string): Promise<void> => {
	assertR2Key(key, 'source/')
	await client().send(new AbortMultipartUploadCommand({ Bucket: r2SourceBucket(), Key: key, UploadId: uploadId }))
}

/**
 * 为指定的 R2 分片签发绑定分片编号和字节数的上传 URL。
 * @param key 原片对象键
 * @param uploadId R2 分片上传会话 ID
 * @param partNumber 分片编号
 * @param contentLength 分片字节数
 * @returns 短期分片上传 URL
 */
export const signR2UploadPart = async (key: string, uploadId: string, partNumber: number, contentLength: number): Promise<string> => {
	assertR2Key(key, 'source/')
	const upload = new UploadPartCommand({ Bucket: r2SourceBucket(), Key: key, UploadId: uploadId, PartNumber: partNumber, ContentLength: contentLength })
	return getSignedUrl(client(), upload, { expiresIn: 1800, signableHeaders: new Set(['content-length']) })
}

/**
 * 合并 R2 分片并复读原片元数据，兼容合并已成功但确认请求中断后的重试。
 * @param key 原片对象键
 * @param uploadId R2 分片上传会话 ID
 * @param parts 按编号排列的分片及其 ETag
 * @param size 原片预期总字节数
 * @returns 已合并原片的大小和 ETag
 */
export const completeR2MultipartUpload = async (
	key: string,
	uploadId: string,
	parts: VideoAssetUploadPartDto[],
	size: number,
): Promise<{ size: number; etag: string }> => {
	assertR2Key(key, 'source/')
	// R2 的分片 ETag 为 MD5，合并后的 ETag 由分片 MD5 的原始字节和分片数生成。
	const digest = createHash('md5').update(Buffer.concat(parts.map(part => Buffer.from(part.etag, 'hex')))).digest('hex')
	const expectedEtag = `${digest}-${parts.length}`
	try {
		await client().send(new CompleteMultipartUploadCommand({
			Bucket: r2SourceBucket(),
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
	const head = await headR2SourceObject(key)
	if (head.size !== size || head.etag !== expectedEtag) {
		throw new Error('R2 合并对象大小或 ETag 校验失败')
	}
	return head
}

/**
 * 读取私有 R2 原片对象元数据。
 * @param key R2 对象键
 * @returns 对象大小和 ETag
 */
const headR2SourceObject = async (key: string): Promise<{ size: number; etag: string }> => {
	assertR2Key(key, 'source/')
	const result = await client().send(new HeadObjectCommand({ Bucket: r2SourceBucket(), Key: key }))
	const size = Number(result.ContentLength)
	const etag = (result.ETag || '').replace(/^"|"$/g, '')
	if (!Number.isSafeInteger(size) || size <= 0 || !etag) {
		throw new Error('R2 对象元数据无效')
	}
	return { size, etag }
}

/**
 * 读取 R2 文本对象。
 * @param key R2 对象键
 * @returns UTF-8 文本
 */
export const readR2Text = async (key: string): Promise<string> => {
	assertR2Key(key, 'dash/')
	const result = await client().send(new GetObjectCommand({ Bucket: videoBuckets().dash, Key: key }))
	if (!result.Body) {
		throw new Error('R2 对象为空')
	}
	return result.Body.transformToString('utf-8')
}

/**
 * 写入 R2 文本对象。
 * @param key R2 对象键
 * @param body 对象内容
 * @returns 写入完成的 Promise
 */
export const writeR2Text = async (key: string, body: string): Promise<void> => {
	assertR2Key(key, 'dash/')
	await client().send(new PutObjectCommand({
		Bucket: videoBuckets().dash,
		Key: key,
		Body: body,
		ContentType: 'application/dash+xml',
		CacheControl: 'public, max-age=60',
	}))
}
