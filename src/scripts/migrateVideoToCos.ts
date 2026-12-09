import {
	AbortMultipartUploadCommand, CompleteMultipartUploadCommand, CreateMultipartUploadCommand, GetObjectCommand,
	HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, UploadPartCommand,
} from '@aws-sdk/client-s3'
import mongoose, { InferSchemaType } from 'mongoose'
import { Readable } from 'node:stream'
import { withMongoDBTransaction } from '../common/MongoDBSessionTool.js'
import { assertR2ObjectKey, getVideoObjectStorageClient, requireEnvironmentVariable } from '../common/R2StorageTool.js'
import { signTencentCdnUrl } from '../common/TencentCdnTool.js'
import { connectMongoDBCluster, findOneAndUpdateWithOperators4MongoDB, selectDataFromMongoDB } from '../dbPool/DbClusterPool.js'
import { VideoAssetJobSchema } from '../dbPool/schema/VideoAssetJobSchema.js'
import { VideoAssetSchema } from '../dbPool/schema/VideoAssetSchema.js'

const assets = VideoAssetSchema
const jobs = VideoAssetJobSchema
type Asset = InferSchemaType<typeof assets.schemaInstance>
type Job = InferSchemaType<typeof jobs.schemaInstance>
const PART_SIZE = 16 * 1024 * 1024
const cos = () => getVideoObjectStorageClient('cos')
const r2 = () => getVideoObjectStorageClient('r2')
const bucket = () => requireEnvironmentVariable('VIDEO_COS_BUCKET')
const validId = (value: string) => /^[a-f0-9]{32}$/.test(value)

const verifyPlayback = async (segment: string): Promise<void> => {
	const response = await fetch(signTencentCdnUrl(`/${segment}`, undefined, true), { headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(15_000) })
	await response.body?.cancel()
	if (!response.ok) { throw new Error(`COS CDN 分片校验失败（${response.status}）`) }
}

const putMultipart = async (key: string, body: Readable, size: number, metadata: Record<string, string>, contentType?: string, cacheControl?: string): Promise<void> => {
	const Bucket = bucket()
	const { UploadId } = await cos().send(new CreateMultipartUploadCommand({ Bucket, Key: key, Metadata: metadata, ContentType: contentType, CacheControl: cacheControl }))
	if (!UploadId) { throw new Error('COS 未返回上传会话') }
	const parts: { PartNumber: number; ETag: string }[] = []
	const buffer = Buffer.allocUnsafe(PART_SIZE)
	let offset = 0
	let received = 0
	const uploadPart = async () => {
		const PartNumber = parts.length + 1
		const { ETag } = await cos().send(new UploadPartCommand({ Bucket, Key: key, UploadId, PartNumber, Body: buffer.subarray(0, offset) }))
		if (!ETag) { throw new Error('COS 未返回分片 ETag') }
		parts.push({ PartNumber, ETag })
		offset = 0
	}
	try {
		for await (const data of body) {
			if (!Buffer.isBuffer(data)) { throw new Error('原件下载未返回二进制数据') }
			received += data.length
			if (received > size) { throw new Error('原件大小发生变化') }
			for (let start = 0; start < data.length;) {
				const copied = data.copy(buffer, offset, start, start + PART_SIZE - offset)
				offset += copied
				start += copied
				if (offset === PART_SIZE) { await uploadPart() }
			}
		}
		if (received !== size) { throw new Error('原件下载大小不符') }
		if (offset) { await uploadPart() }
		await cos().send(new CompleteMultipartUploadCommand({ Bucket, Key: key, UploadId, MultipartUpload: { Parts: parts } }))
	} catch (error) {
		try {
			await cos().send(new AbortMultipartUploadCommand({ Bucket, Key: key, UploadId }))
		} catch (abortError) {
			if (!(abortError instanceof Error) || abortError.name !== 'NoSuchUpload') {
				console.error('取消迁移分片失败', key)
			}
		}
		throw error
	}
}

const copy = async (sourceBucket: string, key: string): Promise<string> => {
	const source = await r2().send(new HeadObjectCommand({ Bucket: sourceBucket, Key: key }))
	const size = source.ContentLength
	if (size === undefined || !source.ETag) { throw new Error('读取 R2 对象元数据失败') }
	const originalEtag = source.ETag.replace(/^"|"$/g, '')
	const head = () => cos().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }))
	let target = await head().catch((error: unknown) => {
		if (error instanceof Error && (error.name === 'NotFound' || error.name === 'NoSuchKey')) { return undefined }
		throw error
	})
	if (!target) {
		const { Body } = await r2().send(new GetObjectCommand({ Bucket: sourceBucket, Key: key, IfMatch: source.ETag }))
		if (!Body) { throw new Error('R2 未返回原件内容') }
		const Metadata = { 'migrated-r2-etag': originalEtag }
		if (size <= PART_SIZE) {
			const data = await Body.transformToByteArray()
			if (data.length !== size) { throw new Error('原件下载大小不符') }
			await cos().send(new PutObjectCommand({
				Bucket: bucket(), Key: key, Body: data, IfNoneMatch: '*', Metadata, ContentType: source.ContentType, CacheControl: source.CacheControl,
			}))
		} else {
			if (!(Body instanceof Readable)) { throw new Error('R2 未返回可流式读取的响应') }
			await putMultipart(key, Body, size, Metadata, source.ContentType, source.CacheControl)
		}
		target = await head()
	}
	if (target.ContentLength !== size || target.Metadata?.['migrated-r2-etag'] !== originalEtag || !target.ETag) {
		throw new Error('COS 对象与 R2 迁移记录不一致')
	}
	return target.ETag.replace(/^"|"$/g, '')
}

const adoptLegacyCos = async (asset: Asset, apply: boolean): Promise<boolean> => {
	const { assetId, attempt, objectKey, manifestKey } = asset
	if (asset.bucket !== bucket() || !validId(assetId) || !attempt || !validId(attempt)
		|| objectKey !== `source/video/${assetId}` || manifestKey !== `dash/${assetId}/${attempt}/manifest.mpd`) {
		return false
	}
	if (!apply) { return true }

	const Bucket = bucket()
	const prefix = `dash/${assetId}/${attempt}/`
	const [original, manifest, files] = await Promise.all([
		cos().send(new HeadObjectCommand({ Bucket, Key: objectKey })),
		cos().send(new HeadObjectCommand({ Bucket, Key: manifestKey })),
		cos().send(new ListObjectsV2Command({ Bucket, Prefix: prefix })),
	])
	const segment = files.Contents?.find(item => item.Key && /\.(m4s|mp4)$/.test(item.Key))?.Key
	if (!original.ContentLength || !original.ETag || !manifest.ContentLength || !segment) {
		throw new Error('旧 COS 素材缺少原件或播放产物')
	}
	assertR2ObjectKey(segment, prefix)
	await verifyPlayback(segment)
	const adopted = await findOneAndUpdateWithOperators4MongoDB<Asset>(
		{ assetId, attempt, objectKey, manifestKey, state: 'ready', publishedManifestKey: null, reclaimStartedAt: null },
		{ $set: {
			storageProvider: 'cos', sourceBucket: Bucket, sourceKey: objectKey, uploadId: attempt,
			sourceSize: original.ContentLength, sourceEtag: original.ETag.replace(/^"|"$/g, ''),
			publishedManifestKey: manifestKey, publishedManifestRevision: asset.manifestRevision ?? 0,
		} },
		assets.schemaInstance, assets.collectionName, { preserveError: true },
	)
	if (!adopted.result) { throw new Error('迁移期间旧 COS 素材已变动') }
	return true
}

const migrate = async (asset: Asset, apply: boolean): Promise<boolean> => {
	if (!asset.sourceKey && asset.objectKey) { return adoptLegacyCos(asset, apply) }
	const { assetId, uploadId, sourceKey, sourceBucket, publishedManifestKey } = asset
	const dashBucket = requireEnvironmentVariable('VIDEO_R2_DASH_BUCKET')
	if (!validId(assetId) || !uploadId || !validId(uploadId) || !sourceKey || !sourceBucket || !publishedManifestKey
		|| sourceKey !== `source/${assetId}/${uploadId}/input`
		|| (sourceBucket !== requireEnvironmentVariable('VIDEO_R2_SOURCE_BUCKET') && sourceBucket !== dashBucket)) {
		return false
	}
	const prefix = `dash/${assetId}/${uploadId}/`
	if (!publishedManifestKey.startsWith(prefix)) { return false }
	const jobFilter = { assetId, uploadId }
	const readJobs = (session?: mongoose.ClientSession) => selectDataFromMongoDB<Job>(
		jobFilter, { jobId: 1, state: 1 }, jobs.schemaInstance, jobs.collectionName, { session, readPreference: 'primary', preserveError: true },
	)
	const finished = (records: Job[]) => records.length > 0 && records.every(job => job.state === 'ready' || job.state === 'skipped')
	const initial = await readJobs()
	if (!initial.result || !finished(initial.result)) { return false }
	if (!apply) { return true }

	const sourceEtag = await copy(sourceBucket, sourceKey)
	let segment: string | undefined
	let copiedManifest = false
	let cursor: string | undefined
	do {
		const page = await r2().send(new ListObjectsV2Command({ Bucket: dashBucket, Prefix: prefix, ContinuationToken: cursor }))
		for (const { Key } of page.Contents ?? []) {
			if (!Key) { throw new Error('R2 对象缺少键') }
			assertR2ObjectKey(Key, prefix)
			await copy(dashBucket, Key)
			copiedManifest ||= Key === publishedManifestKey
			if (!segment && /\.(m4s|mp4)$/.test(Key)) { segment = Key }
		}
		if (page.IsTruncated && (!page.NextContinuationToken || page.NextContinuationToken === cursor)) {
			throw new Error('R2 清单对象列表没有推进')
		}
		cursor = page.IsTruncated ? page.NextContinuationToken : undefined
	} while (cursor)
	if (!copiedManifest || !segment) { throw new Error('COS 缺少 DASH 清单或分片') }
	await verifyPlayback(segment)

	await withMongoDBTransaction(async session => {
		const latest = await readJobs(session)
		if (!latest.result || !finished(latest.result)) { throw new Error('迁移期间转码任务状态已改变') }
		const options = { session, preserveError: true }
		const updated = await findOneAndUpdateWithOperators4MongoDB<Asset>({
			assetId, uploadId, kind: 'video', state: 'ready', storageProvider: { $ne: 'cos' }, sourceBucket,
			publishedManifestKey, manifestRevision: asset.manifestRevision, reclaimStartedAt: null,
		}, { $set: { storageProvider: 'cos', sourceBucket: bucket(), sourceEtag }, $unset: { multipartUploadId: '' } },
		assets.schemaInstance, assets.collectionName, options)
		if (!updated.result) { throw new Error('迁移期间视频素材已变动') }
		for (const job of latest.result) {
			const updatedJob = await findOneAndUpdateWithOperators4MongoDB<Job>(
				{ ...jobFilter, jobId: job.jobId, state: job.state }, { $set: { storageProvider: 'cos', sourceEtag } },
				jobs.schemaInstance, jobs.collectionName, options,
			)
			if (!updatedJob.result) { throw new Error('迁移期间分档任务已变动') }
		}
	})
	return true
}

const run = async () => {
	const apply = process.argv.includes('--apply')
	if (apply) { signTencentCdnUrl('/dash/probe', undefined, true) }
	await connectMongoDBCluster()
	const query = await selectDataFromMongoDB<Asset>(
		{ kind: 'video', state: 'ready', storageProvider: { $ne: 'cos' }, reclaimStartedAt: null },
		undefined, assets.schemaInstance, assets.collectionName, { readPreference: 'primary', preserveError: true },
	)
	let eligible = 0
	let skipped = 0
	let failed = 0
	for (const asset of query.result ?? []) {
		try {
			if (await migrate(asset, apply)) { eligible++ } else { skipped++ }
		} catch (error) {
			failed++
			console.error('迁移失败', asset.assetId, error instanceof Error ? error.name : '未知错误')
		}
	}
	console.info(JSON.stringify({ mode: apply ? 'apply' : 'inventory', eligible, skipped, failed }))
	if (failed) { process.exitCode = 1 }
}

try {
	await run()
} catch (error) {
	console.error('无法运行 COS 迁移', error instanceof Error ? error.name : '未知错误')
	process.exitCode = 1
} finally {
	await mongoose.disconnect()
}
