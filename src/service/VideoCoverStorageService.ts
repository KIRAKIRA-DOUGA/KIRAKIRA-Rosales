import { randomUUID } from 'node:crypto'
import COS from 'cos-nodejs-sdk-v5'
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

const coverKey = (assetId: string): string => `covers/${assetId}.jpg`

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
 * @returns 成品存在且格式、大小有效时为 true，其他查询错误继续抛出
 */
export const hasPublishedCover = async (bucket: string, assetId: string): Promise<boolean> => {
	const { cos, region } = coverStorage()
	try {
		const object = await runCoverCosRequest('查询 COS 封面成品', () => cos.headObject({ Bucket: bucket, Region: region, Key: coverKey(assetId) }))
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
 * @returns 成品生成且通过校验时完成，复制、转换或核对失败时抛出错误
 */
export const publishCover = async (bucket: string, objectKey: string, assetId: string, sourceVersion: string): Promise<void> => {
	assertSourceVersion(sourceVersion)
	const { cos, region } = coverStorage()
	const protectedCopy = { Bucket: bucket, Region: region, Key: `source/cover-processing/${assetId}/${randomUUID()}` }
	const outputKey = coverKey(assetId)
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
 * @returns 已清理两个对象键的所有版本
 */
export const reclaimCoverAsset = async (bucket: string, objectKey: string, assetId: string): Promise<void> => {
	if (!/^[a-f0-9]{32}$/.test(assetId) || bucket !== process.env.VIDEO_COS_BUCKET || objectKey !== `source/cover/${assetId}`) {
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
	for (const key of [objectKey, coverKey(assetId)]) {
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
