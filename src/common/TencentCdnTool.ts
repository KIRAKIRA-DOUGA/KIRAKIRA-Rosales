import { createHash } from 'node:crypto'

const DEFAULT_CDN_URL_TTL_SECONDS = 14_400

const tencentCdnOrigin = (cos: boolean): string => {
	const value = (cos ? process.env.VIDEO_COS_DASH_CDN_ORIGIN : process.env.VIDEO_CDN_ORIGIN) || ''
	const origin = new URL(value)
	if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
		throw new Error('腾讯云 CDN 播放域名必须使用不带路径的 HTTPS URL')
	}
	return origin.origin
}

const tencentCdnKey = (cos: boolean): string => {
	const key = (cos ? process.env.VIDEO_COS_DASH_CDN_KEY : process.env.VIDEO_CDN_KEY) || ''
	if (!/^[A-Za-z0-9]{6,40}$/.test(key)) {
		throw new Error('腾讯云 CDN Type D 密钥格式无效，须为 6–40 位字母或数字')
	}
	return key
}

/**
 * 读取腾讯云 CDN Type D 鉴权有效时长（须与控制台配置保持一致）。
 * @returns 有效时长（秒）
 */
export const getTencentCdnUrlTtlSeconds = (): number => {
	const raw = process.env.VIDEO_CDN_TTL_SECONDS
	if (raw === undefined || raw === '') {
		return DEFAULT_CDN_URL_TTL_SECONDS
	}
	const parsed = Number(raw)
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		throw new Error('腾讯云 CDN 鉴权有效时长配置无效')
	}
	return parsed
}

/**
 * 生成腾讯云 CDN Type D 鉴权 URL（`?sign=md5(key + path + t)&t=<十进制签发秒>`）。
 * @param path CDN 对象路径，必须以 `/` 开头且不含查询参数
 * @param issuedAt Unix 秒级签发时间（十进制）
 * @param cos 分片是否在 COS
 * @returns 带 sign 和 t 参数的 HTTPS 播放 URL
 */
export const signTencentCdnUrl = (path: string, issuedAt = Math.floor(Date.now() / 1000), cos = false): string => {
	const hasControlCharacter = [...path].some(character => {
		const code = character.charCodeAt(0)
		return code < 0x20 || code === 0x7f
	})
	if (!path.startsWith('/') || path.includes('?') || path.includes('#') || path.includes('..') || path.includes('\\') || hasControlCharacter) {
		throw new Error('腾讯云 CDN 对象路径无效')
	}
	if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) {
		throw new Error('腾讯云 CDN 签发时间戳无效')
	}
	const encodedPath = path.split('/').map(segment => encodeURIComponent(segment)).join('/')
	const timestamp = String(issuedAt)
	const sign = createHash('md5').update(`${tencentCdnKey(cos)}${encodedPath}${timestamp}`).digest('hex')
	return `${tencentCdnOrigin(cos)}${encodedPath}?sign=${sign}&t=${timestamp}`
}
