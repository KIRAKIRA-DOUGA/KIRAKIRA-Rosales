import type { mongo, QuerySelector, RootQuerySelector, Types } from 'mongoose'

/**
 * 数据操作的结果列表（结果为对象数组）
 */
export type DbPoolResultsType<T> = {
	/** 操作是否成功 */
	success: boolean;
	/** 附加消息 */
	message: string;
	/** 错误信息（如果有的话） */
	error?: unknown;
	/** 数据操作的结果数组（如果有的话） */
	result?: (T & { _id?: string })[];
}

/**
 * 数据操作的结果（结果为对象）
 */
export type DbPoolResultType<T> = {
	/** 操作是否成功 */
	success: boolean;
	/** 附加消息 */
	message: string;
	/** 错误信息（如果有的话） */
	error?: unknown;
	/** 数据操作的结果对象（如果有的话） */
	result?: T & { _id?: string };
}

/**
 * success 更新操作是否成功
 * message 附加消息
 * error 错误信息（如果有的话）
 * result 更新操作的结果（如果有的话）
	* acknowledged 是否更新成功
	* matchedCount 匹配到的数量（在更新操作之前，匹配到多少条应该被更新的数据）
	* modifiedCount 实际更新数量（在更新操作之后，实际更新的数据）
 */
export type UpdateResultType = {
	success: boolean;
	message: string;
	error?: unknown;
	result?: {
		acknowledged: boolean;
		matchedCount: number;
		modifiedCount: number;
	};
}

/**
 * 按字段类型检查查询值和操作符。数组字段也可以按其中一项查询。
 * 例如 { status: { $in: ['A', 'B'] } } 匹配任一状态，{ tags: { $all: ['tech', 'health'] } } 要求标签包含两项。
 * { tags: { $size: 3 } } 指定数组长度，{ age: { $type: 'number' } } 匹配字段的 BSON 类型。
 */
type QueryField<Value> = mongo.AlternativeType<Value> | QuerySelector<Value>

/**
 * MongoDB 查询条件，相当于 SQL 中的 WHERE。CRUD 从传入的 Schema 推断字段类型。
 * 例如数值字段 uid 可以写成 { uid: 42 }，根级 $expr 则可以比较两个表达式。
 */
export type QueryType<T> = {
	// 未显式声明的 _id 由 Mongoose 生成，可以用 ObjectId 或其字符串形式查询。
	[K in keyof T | '_id']?: QueryField<K extends keyof T ? T[K] : Types.ObjectId | string>;
} & Pick<RootQuerySelector<T>, '$expr' | '$text' | '$where' | '$comment'> & {
	$and?: QueryType<T>[]; // 与
	$or?: QueryType<T>[]; // 或
	$nor?: QueryType<T>[]; // 所有子条件均不匹配
	// 支持嵌套字段，例如 { 'phone.number': { $exists: true } }。
	[path: `${string}.${string}`]: unknown;
}

// 数据库 Update，相当于 SQL UPDATE 中的 SET
export type UpdateType<T> = {
	[K in keyof T]?: T[K];
} & {
	$inc?: {
		[K in keyof T]?: T[K] extends number ? number : never; // 仅允许对数字类型进行自增/自减操作
	};
}

// 数据库 Select 投影，相当于 SQL 中的 SELECT
export type SelectType<T> = {
	[K in keyof T]?: 1;
} & { _id?: 0 | 1 };

// 数据库排序，相当于 SQL 中的 ORDER BY
export type OrderByType<T> = {
	[K in keyof T]?: 1 | -1;
}
