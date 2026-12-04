import bcrypt from 'bcrypt'
import { timingSafeEqual } from 'node:crypto'

const HASH_ROUND = 8 // Bcrypt Hash 轮次，数值越大越慢，越安全。 // WARN 千万不要改！否则所有用户都无法登录
/**
 * 使用 Bcrypt Hash 一个字符串
 * @param password 原密码
 * @returns 被 Hash 的字符串
 */
export function hashStringSync(originString: string): string {
	return bcrypt.hashSync(originString, HASH_ROUND)
}

/**
 * 校验被 Bcrypt Hash 过的字符串
 * @param originString 原字符串
 * @param hashedString 被 Bcrypt Hash 过的字符串
 * @returns 校验结果，合法返回 true，不合法返回 false
 */
export function compareStringSync(originString: string, hashedString: string): boolean {
	return bcrypt.compareSync(originString, hashedString)
}

/**
 * 以常量时间比较两个字符串，避免通过响应耗时推测密钥或令牌内容
 * @param actualString 外部传入的字符串
 * @param expectedString 期望的字符串
 * @returns 两者 UTF-8 字节完全一致时返回 true，否则返回 false
 */
export const safeEqualString = (actualString: string, expectedString: string): boolean => {
	const actual = Buffer.from(actualString)
	const expected = Buffer.from(expectedString)

	// timingSafeEqual 要求长度一致，长度本身不属于需要保护的秘密。
	return actual.length === expected.length && timingSafeEqual(actual, expected)
}
