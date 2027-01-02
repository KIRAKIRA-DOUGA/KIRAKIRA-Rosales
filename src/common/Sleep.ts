/**
 * 等待指定的毫秒数
 * @param ms 等待时长（毫秒）
 * @returns 定时器触发时完成的 Promise
 */
export const sleep = (ms: number): Promise<unknown> => {
	return new Promise(resolve => {
		setTimeout(resolve, ms)
	})
}
