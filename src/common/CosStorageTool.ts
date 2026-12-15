import { GetObjectCommand, GetObjectCommandOutput, S3Client } from '@aws-sdk/client-s3'
import { sts } from 'tencentcloud-sdk-nodejs-sts'
import { requireEnvironmentVariable } from './R2StorageTool.js'

let cosImageClient: S3Client | undefined

/**
 * 从私有 COS 桶读取图片流及对象元数据。
 * @param bucket 图片所在的 COS 桶名
 * @param key 已校验的图片对象键
 * @returns COS 返回的对象内容及元数据
 */
export const getCosImageObject = (bucket: string, key: string): Promise<GetObjectCommandOutput> => {
	const region = requireEnvironmentVariable('VIDEO_COS_REGION')
	cosImageClient ??= new S3Client({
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
	return cosImageClient.send(new GetObjectCommand({ Bucket: bucket, Key: key }))
}

/**
 * 为图片上传签发权限限定在同一桶指定对象路径的 COS 凭证。
 * @param bucket COS 桶名
 * @param region COS 地域
 * @param key 图片对象键
 * @param actions 允许执行的 COS 操作
 * @param durationSeconds 凭证有效期
 * @returns COS SDK 所需的临时密钥、会话令牌及有效期
 */
export const issueCosCredentials = async (
	bucket: string, region: string, key: string, actions: readonly string[], durationSeconds: number,
) => {
	const appId = bucket.match(/-(\d+)$/)?.[1]
	if (!appId) { throw new Error('COS 桶名缺少 APPID') }
	const secretId = requireEnvironmentVariable('VIDEO_STS_SECRET_ID')
	const secretKey = requireEnvironmentVariable('VIDEO_STS_SECRET_KEY')
	const client = new sts.v20180813.Client({ credential: { secretId, secretKey }, region })
	const resource = `qcs::cos:${region}:uid/${appId}:${bucket}/${key}`
	const action = actions.map(name => `name/cos:${name}`)
	const policy = { version: '2.0', statement: [{ effect: 'allow', action, resource: [resource] }] }
	const startTime = Math.floor(Date.now() / 1000)
	const { Credentials, ExpiredTime } = await client.GetFederationToken({
		Name: 'RosalesMedia',
		Policy: encodeURIComponent(JSON.stringify(policy)),
		DurationSeconds: durationSeconds,
	})
	if (!Credentials?.TmpSecretId || !Credentials.TmpSecretKey || !Credentials.Token || !ExpiredTime) {
		throw new Error('COS 未返回完整凭证')
	}
	return {
		TmpSecretId: Credentials.TmpSecretId,
		TmpSecretKey: Credentials.TmpSecretKey,
		SecurityToken: Credentials.Token,
		StartTime: startTime,
		ExpiredTime,
	}
}
