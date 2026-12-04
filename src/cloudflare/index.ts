import { getCloudflareRFC3339ExpiryDateTime } from '../common/GetCloudflareRFC3339ExpiryDateTime.js'
import { logging } from '../service/loggingService.js'

/**
 * 生成一个预签名 URL，该 URL 可以用于向 Cloudflare Images 上传图片
 * @param fileName 上传到 Cloudflare Images 后使用的图片 ID，可省略文件后缀名，建议使用 URL 友好字符
 * @param expiresIn 预签名 URL 的有效期限，单位：秒。默认 660秒（11 分钟），最小 600（10 分钟），最大 21600（360 分钟，6 小时）
 * @param metaData 图片元数据
 * @returns 预签名 URL，该 URL 可以用于向 Cloudflare Images 上传图片
 */
export const createCloudflareImageUploadSignedUrl = async (fileName?: string, expiresIn: number = 660, metaData?: Record<string, string>): Promise<string | undefined> => {
	try {
		const imagesEndpointUrl = process.env.CF_IMAGES_ENDPOINT_URL
		const imagesToken = process.env.CF_IMAGES_TOKEN

		if (expiresIn < 600) {
			logging('ERROR', '无法创建 Cloudflare Images 预签名 URL, 过期时间必须大于等于 120 秒 （2 分钟）', undefined, { fileName, expiresIn, metaData })
			return undefined
		}

		if (expiresIn > 21600) {
			logging('ERROR', '无法创建 Cloudflare Images 预签名 URL, 过期时间必须大于等于 21600 秒（360 分钟，6 小时）', undefined, { fileName, expiresIn, metaData })
			return undefined
		}

		if (!imagesEndpointUrl && !imagesToken) {
			logging('ERROR', '无法创建 Cloudflare Images 预签名 URL： imagesEndpointUrl 和 imagesToken 可能为空。请检查环境变量设置（CF_IMAGES_ENDPOINT_URL, CF_IMAGES_TOKEN）', undefined, { fileName, expiresIn, metaData })
			return undefined
		}

		const formData = new FormData()
		formData.append('expiry', getCloudflareRFC3339ExpiryDateTime(expiresIn)) // 生成的日期格式为：2024-03-17T13:47:28Z
		if (fileName) { formData.append('id', fileName) }
		if (metaData) { formData.append('metaData', JSON.stringify(metaData)) }

		try {
			const imageUploadSignedUrlResponse = await fetch(imagesEndpointUrl, {
				method: 'POST',
				body: formData,
				headers: {
					Authorization: `Bearer ${imagesToken}`,
				},
			})
			if (!imageUploadSignedUrlResponse.ok) {
				logging('ERROR', `无法创建 Cloudflare Images 预签名 URL, HTTP error! status: ${imageUploadSignedUrlResponse.status}`, undefined, { fileName, expiresIn, metaData })
				return undefined
			}

			const imageUploadSignedUrlResult = await imageUploadSignedUrlResponse.json()

			const imageUploadSignedUrl = imageUploadSignedUrlResult?.result?.uploadURL
			if (imageUploadSignedUrlResult.success && imageUploadSignedUrl) {
				return imageUploadSignedUrl
			} else {
				logging('ERROR', '无法创建 Cloudflare Images 预签名 URL：未能创建 URL！', undefined, { fileName, expiresIn, metaData })
				return undefined
			}
		} catch (error) {
			logging('ERROR', '无法创建 Cloudflare Images 预签名 URL：网络请求失败！', error, { errorDetail: error?.response?.data?.errors, fileName, expiresIn, metaData })
			return undefined
		}
	} catch (error) {
		logging('ERROR', '创建 Cloudflare Images 上传预签名 URL 失败：', error)
	}
}
