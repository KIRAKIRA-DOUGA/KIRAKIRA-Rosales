import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

const DEFAULT_CDN_URL_TTL_SECONDS = 3600

const tencentCdnOrigin = (): string => {
	const value = process.env.VIDEO_CDN_ORIGIN || ''
	const origin = new URL(value)
	if (origin.protocol !== 'https:' || origin.pathname !== '/' || origin.search || origin.hash || origin.username || origin.password) {
		throw new Error('腾讯云 CDN 播放域名必须使用不带路径的 HTTPS URL')
	}
	return origin.origin
}

const tencentCdnKey = (): string => {
	const key = process.env.VIDEO_CDN_KEY || ''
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
 * @returns 带 sign 和 t 参数的 HTTPS 播放 URL
 */
export const signTencentCdnUrl = (path: string, issuedAt = Math.floor(Date.now() / 1000)): string => {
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
	const sign = createHash('md5').update(`${tencentCdnKey()}${encodedPath}${timestamp}`).digest('hex')
	return `${tencentCdnOrigin()}${encodedPath}?sign=${sign}&t=${timestamp}`
}

const manifestSecret = (): Buffer => {
	const value = process.env.VIDEO_MANIFEST_SECRET || ''
	if (Buffer.byteLength(value) < 32) { throw new Error('未配置视频清单网关密钥') }
	return Buffer.from(value)
}

/**
 * 为清单网关生成 HMAC-SHA256 访问令牌。
 * @param assetId 视频素材 ID
 * @param expires 令牌过期时间戳（Unix 秒）
 * @returns 十六进制 HMAC 令牌
 */
export const createManifestGatewayToken = (assetId: string, expires: number): string => createHmac('sha256', manifestSecret()).update(`${assetId}/${expires}`).digest('hex')

/**
 * 校验清单网关访问令牌的有效性与过期时间。
 * @param assetId 视频素材 ID
 * @param expires 令牌过期时间戳（Unix 秒）
 * @param token 请求携带的十六进制 HMAC 令牌
 * @returns 是否通过校验
 */
export const verifyManifestGatewayToken = (assetId: string, expires: number, token: string): boolean => {
	if (!Number.isSafeInteger(expires) || expires <= Math.floor(Date.now() / 1000) || !/^[a-f0-9]{64}$/.test(token)) { return false }
	const expected = Buffer.from(createManifestGatewayToken(assetId, expires))
	const actual = Buffer.from(token)
	return expected.length === actual.length && timingSafeEqual(expected, actual)
}

const expand = (pattern: string, id: string, number: number, time: number, bandwidth: string): string => pattern
	.replaceAll('$RepresentationID$', id)
	.replaceAll('$Time$', String(time))
	.replaceAll('$Bandwidth$', bandwidth)
	.replace(/\$Number(?:%0(\d{1,2})d)?\$/g, (_match, width: string | undefined) => String(number).padStart(Number(width || 0), '0'))

/**
 * 为主 MPD 中的媒体地址生成带腾讯云 CDN Type D 签名的播放清单。
 * - 旧版 SegmentTemplate（`.m4s` 分片）：展开为逐分片签名的 SegmentList。
 * - 新版单文件 DASH（`BaseURL` + 字节范围 SegmentList）：只签名 `BaseURL`，
 *   `Initialization@range` / `SegmentURL@mediaRange` 原样保留，由播放器发起 HTTP Range 请求。
 * @param manifest R2 中的分档或主 MPD
 * @param issuedAt 签发时间戳（Unix 秒）
 * @param basePath 主 MPD 所在的 CDN 路径前缀
 * @returns 可直接播放的带签名 MPD
 */
export const renderSignedManifest = (manifest: string, issuedAt: number, basePath = '/'): string => {
	if (!basePath.startsWith('/') || !basePath.endsWith('/') || basePath.includes('..') || basePath.includes('\\')) {
		throw new Error('腾讯云 CDN 清单基路径无效')
	}
	return manifest.replace(/<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/g, (_full, attrs: string, content: string) => {
		const id = attrs.match(/\bid="([^"]+)"/)?.[1] || ''
		const bandwidth = attrs.match(/\bbandwidth="([^"]+)"/)?.[1] || ''
		const signedBase = content.replace(/(<BaseURL>\s*)([^<\s]+)(\s*<\/BaseURL>)/g, (_base, before: string, value: string, after: string) => {
			if (/^https?:\/\//.test(value)) { return _base }
			return before + signTencentCdnUrl(`${basePath}${value}`, issuedAt).replaceAll('&', '&amp;') + after
		})
		const rendered = signedBase.replace(/<SegmentTemplate\b([^>]*)>([\s\S]*?)<\/SegmentTemplate>/g, (_template, templateAttrs: string, templateContent: string) => {
			const initialization = templateAttrs.match(/\binitialization="([^"]+)"/)?.[1]
			const media = templateAttrs.match(/\bmedia="([^"]+)"/)?.[1]
			const startNumber = Number(templateAttrs.match(/\bstartNumber="(\d+)"/)?.[1] || 1)
			const timeline = templateContent.match(/<SegmentTimeline\b[^>]*>[\s\S]*?<\/SegmentTimeline>/)?.[0]
			if (!initialization || !media || !timeline) { return _template }
			// URL 的 & 在 XML 属性中需要转义，播放器解析后仍使用原始的腾讯云 CDN Type D 签名参数。
			const initUrl = signTencentCdnUrl(`${basePath}${expand(initialization, id, startNumber, 0, bandwidth)}`, issuedAt).replaceAll('&', '&amp;')
			const segments: string[] = []
			let number = startNumber
			let time = 0
			for (const entry of timeline.matchAll(/<S\b([^>]*)\/?>(?:<\/S>)?/g)) {
				const s = entry[1]
				const duration = Number(s.match(/\bd="(\d+)"/)?.[1] || 0)
				const repeat = Number(s.match(/\br="(-?\d+)"/)?.[1] || 0)
				const explicit = s.match(/\bt="(\d+)"/)?.[1]
				if (explicit) { time = Number(explicit) }
				if (!duration || repeat < 0) { return _template }
				for (let index = 0; index <= repeat; index += 1) {
					const segmentUrl = signTencentCdnUrl(`${basePath}${expand(media, id, number, time, bandwidth)}`, issuedAt).replaceAll('&', '&amp;')
					segments.push(`<SegmentURL media="${segmentUrl}"/>`)
					number += 1
					time += duration
				}
			}
			const attrsWithoutTemplate = templateAttrs.replace(/\s+(?:initialization|media)="[^"]*"/g, '')
			return `<SegmentList${attrsWithoutTemplate}><Initialization sourceURL="${initUrl}"/>${timeline}${segments.join('')}</SegmentList>`
		})
		return `<Representation${attrs}>${rendered}</Representation>`
	})
}
