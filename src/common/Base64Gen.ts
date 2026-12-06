import { Base64 } from 'js-base64'

/**
 * 将字符串编码为 Base64
 * @param str 待编码的字符串
 * @returns Base64 编码后的字符串
 */
export const strToBase64 = (str: string): string => {
	return Base64.encode(str)
}

/**
 * 将 Base64 字符串解码为文本
 * @param base64 待解码的 Base64 字符串
 * @returns 解码后的文本
 */
export const base64ToStr = (base64: string): string => {
	return Base64.decode(base64)
}
