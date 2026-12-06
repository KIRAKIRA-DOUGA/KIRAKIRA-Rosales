import { logging } from '../service/loggingService.js'

/**
 *
 * 在 js 中为一个复杂对象数组去重
 * BY: ChatGPT-4, 02
 *
 * @param array 被去重的数组
 * @returns 去重完成的数组
 */
export const removeDuplicateObjects = <T>(array: T[]): T[] => {
	if (array && array.length > 0) {
		const uniqueJSONStrings = new Set()

		return array.filter(item => {
			const jsonString: string = JSON.stringify(item)
			if (!uniqueJSONStrings.has(jsonString)) {
				uniqueJSONStrings.add(jsonString)
				return true
			}
			return false
		})
	} else {
		return [] as T[]
	}
}

type NestedArray<T> = T | NestedArray<T>[]

/**
 *
 * 去除对象数组中的重复对象，递归深度比较且提供更好的鲁棒性
 * // ? 去重时，对象的属性顺序发生变化时无法比较, {foo: 1, bar: 2} 和 {bar: 2, foo: 1} 算作不同的对象，性能更好
 * BY: ChatGPT-4, 02
 *
 * @param inputArray 被去重的数组
 * @returns 去重完成的数组
 */
export const removeDuplicateObjectsInDeepArrayStrong = <T>(inputArray: NestedArray<T>): T[] => {
	try {
		/**
		 * 将输入数组扁平化为一维数组
		 * @param arr 待展开的嵌套数组或单个元素
		 * @returns 按原顺序排列的一维数组
		 */
		const flattenArray = <T>(arr: NestedArray<T>): T[] => {
			if (!Array.isArray(arr)) {
				return [arr]
			}

			return arr.reduce<T[]>((flat, toFlatten) => {
				return flat.concat(flattenArray(toFlatten))
			}, [])
		}

		/**
		 * 比较两个值的 JSON 序列化结果
		 * @param obj1 第一个值
		 * @param obj2 第二个值
		 * @returns 两个值的 JSON 表示一致时返回 true
		 */
		const isEqual = (obj1: unknown, obj2: unknown): boolean => {
			return JSON.stringify(obj1) === JSON.stringify(obj2)
		}

		/**
		 * 去除重复的对象
		 * @param arr 待去重的一维数组
		 * @returns 按原顺序保留每个对象第一次出现的结果
		 */
		const removeDuplicates = <T>(arr: T[]): T[] => {
			return arr.filter((value, index, self) => {
				return self.findIndex(item => isEqual(item, value)) === index
			})
		}

		if (inputArray && Array.isArray(inputArray) && inputArray.length > 0) {
			const flattenedArray = flattenArray<T>(inputArray)
			return removeDuplicates<T>(flattenedArray)
		} else {
			logging('ERROR', 'something error in function removeDuplicateObjectsStrongInDeepArray, required data "inputArray" is empty')
			return []
		}
	} catch (_error) {
		logging('ERROR', 'something error in function removeDuplicateObjectsStrongInDeepArray')
		return []
	}
}

/**
 * 按键名和属性值比较两个对象
 * @param a 第一个对象
 * @param b 第二个对象
 * @returns 两个对象均存在、键名相同且每个对应属性值严格相等时返回 true
 */
const objectsAreEqual = <T>(a: T, b: T): boolean => {
	if (a && b) {
		const keysA = Object.keys(a).sort()
		const keysB = Object.keys(b).sort()
		if (keysA.length !== keysB.length) {
			return false
		}

		for (let i = 0; i < keysA.length; i++) {
			if (keysA[i] !== keysB[i] || a[keysA[i]] !== b[keysB[i]]) {
				return false
			}
		}

		return true
	} else {
		logging('ERROR', 'something error in function objectsAreEqual, required data "a" or "b" is empty')
		return false
	}
}


/**
 *
 * 去除对象数组中的重复对象，递归深度比较且提供更好的鲁棒性
 * // > 去重时，对象的属性顺序发生变化时仍然可以比较，{foo: 1, bar: 2} 和 {bar: 2, foo: 1} 算作相同的对象，性能降低
 * BY: ChatGPT-4, 02
 *
 * @param inputArray 被去重的数组
 * @returns 去重完成的数组
 */
export const removeDuplicateObjectsInDeepArrayAndDeepObjectStrong = <T>(inputArray: NestedArray<T>): T[] => {
	try {
		/**
		 * 将输入数组扁平化为一维数组
		 * @param arr 待展开的嵌套数组或单个元素
		 * @returns 按原顺序排列的一维数组
		 */
		const flattenArray = <T>(arr: NestedArray<T>): T[] => {
			if (!Array.isArray(arr)) {
				return [arr]
			}

			return arr.reduce<T[]>((flat, toFlatten) => {
				return flat.concat(flattenArray(toFlatten))
			}, [])
		}

		/**
		 * 去除重复的对象
		 * @param arr 待去重的一维数组
		 * @returns 按原顺序保留每个对象第一次出现的结果
		 */
		const removeDuplicates = <T>(arr: T[]): T[] => {
			return arr.filter((value, index, self) => {
				return self.findIndex(item => objectsAreEqual<T>(item, value)) === index
			})
		}

		if (inputArray && Array.isArray(inputArray) && inputArray.length > 0) {
			const flattenedArray = flattenArray<T>(inputArray)
			return removeDuplicates<T>(flattenedArray)
		} else {
			logging('ERROR', 'something error in function removeDuplicateObjectsStrongInDeepArray, required data "inputArray" is empty')
			return []
		}
	} catch (_error) {
		logging('ERROR', 'something error in function removeDuplicateObjectsStrongInDeepArray')
		return []
	}
}

/**
 * 去重合并两个对象数组
 * BY: ChatGPT-4, 02
 *
 * @param arr1 要合并的第一个对象数组
 * @param arr2 要合并的第二个对象数组
 *
 * @returns 合并后的新对象数组，包含去重处理
 */
export const mergeAndDeduplicateObjectArrays = <T>(arr1: T[], arr2: T[]): T[] => {
	try {
		// 检查数组是否为空
		if (arr1 || arr2) {
			// 处理空数组情况
			if (arr1 === undefined || arr1 === null) { return arr2 }
			if (arr2 === undefined || arr2 === null) { return arr1 }

			// 合并数组并去重
			const mergedArray: T[] = [...arr1, ...arr2]
			const uniqueArray: T[] = []


			mergedArray.forEach((item: T) => {
				if (!uniqueArray.some((uniqueItem: T) => objectsAreEqual(item, uniqueItem))) {
					uniqueArray.push(item)
				}
			})

			return uniqueArray
		} else {
			logging('ERROR', 'something error in function mergeAndDeduplicateObjectArrays, required data "inputArray(arr1 and arr2)" is empty')
			return []
		}
	} catch (_error) {
		logging('ERROR', 'something error in function mergeAndDeduplicateObjectArrays')
		return []
	}
}
