import { sts } from 'tencentcloud-sdk-nodejs-sts'
import { requireEnvironmentVariable } from './R2StorageTool.js'

/**
 * 为当前上传或转码租约签发权限限定在同一桶指定对象路径的 COS 凭证。
 * @param bucket COS 桶名
 * @param region COS 地域
 * @param key 对象键或以星号结尾的前缀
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
