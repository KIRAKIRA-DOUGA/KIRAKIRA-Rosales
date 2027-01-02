import { ReadPreferenceMode } from 'mongodb'
import mongoose, { ClientSession, InferSchemaType, Model, PipelineStage, Schema, UpdateQueryKnownOnly, UpdateWithAggregationPipeline } from 'mongoose'
import { DbPoolResultsType, DbPoolResultType, OrderByType, QueryType, SelectType, UpdateResultType, UpdateType } from './DbClusterPoolTypes.js'
import { FavoritesSchema } from './schema/FavoritesSchema.js'
import { SequenceValueSchema } from './schema/SequenceSchema.js'
import { UserTotpAuthenticatorSchema } from './schema/UserSchema.js'
import { RemovedVideoSchema, VideoSchema } from './schema/VideoSchema.js'
import { VideoVoteSchema } from './schema/VideoVoteSchema.js'
import { RemovedVideoCommentSchema, VideoCommentSchema, VideoCommentVoteSchema } from './schema/VideoCommentSchema.js'
import { VideoWatchRecordSchema } from './schema/VideoWatchRecordSchema.js'
import { logging } from '../service/loggingService.js'

/**
 * 共通 CRUD 可指定会话或本次操作的读偏好。两者都省略时沿用连接设置。
 * 传入会话时直接抛出原始异常，保留驱动错误标签，由调用方决定事务如何处理。
 */
export type DbPoolOptions =
	| { session: ClientSession; readPreference?: never }
	| { session?: never; readPreference?: ReadPreferenceMode }

/**
 * 连接 MongoDB，并在接收请求前完成所需的索引初始化。
 * @returns 连接及索引初始化完成后结束，失败时以状态码 1 退出。
 */
export const connectMongoDBCluster = async (): Promise<void> => {
	try {
		const databaseUri = process.env.MONGODB_URI?.trim()
		const databaseUsername = process.env.MONGODB_USERNAME
		const databasePassword = process.env.MONGODB_PASSWORD
		if (!databaseUri) {
			logging('ERROR', '创建数据库连接失败，MONGODB_URI 为空', undefined, undefined, { recordingLogs: false })
			process.exit(1)
		}

		// 保留必填库名检查，防止驱动回退到默认的 test 库并在其中创建索引。
		const databasePath = databaseUri.match(/^mongodb(?:\+srv)?:\/\/[^/?#]+\/([^/?#]+)(?:\?|$)/)?.[1]
		const databaseName = decodeURIComponent(databasePath ?? '').trim()
		if (!databaseName || databaseName === '.' || databaseName === '..') {
			logging('ERROR', '创建数据库连接失败，MONGODB_URI 必须包含数据库名称', undefined, undefined, { recordingLogs: false })
			process.exit(1)
		}

		// 驱动不区分参数名的大小写，参数值保持原样。
		const query = databaseUri.includes('?') ? databaseUri.slice(databaseUri.indexOf('?') + 1) : ''
		const uriParameters = new Map<string, string>()
		for (const [name, value] of new URLSearchParams(query)) {
			uriParameters.set(name.toLowerCase(), value)
		}

		// 证书只接受环境变量中的 Base64 文本，禁止通过 URI 传入文件路径或证书内容。
		const certificateParameters = [
			'tlscafile', 'tlscertificatekeyfile', 'tlscertificatekeyfilepassword', 'tlscrlfile',
			'ca', 'cert', 'key', 'pfx', 'passphrase', 'crl', 'securecontext',
		]
		if (certificateParameters.some(name => uriParameters.has(name))) {
			logging('ERROR', '创建数据库连接失败，MongoDB 证书和私钥仅支持 Base64 环境变量', undefined, undefined, { recordingLogs: false })
			process.exit(1)
		}

		// TLS 由 URI 控制。启用后始终校验服务端证书和主机名。
		const connectionOptions: mongoose.ConnectOptions = {
			tlsAllowInvalidCertificates: false,
			tlsAllowInvalidHostnames: false,
		}
		// 保留原有的读偏好，URI 显式指定时交给驱动处理。
		if (!uriParameters.has('readpreference')) {
			connectionOptions.readPreference = ReadPreferenceMode.secondaryPreferred
		}

		// 独立凭据整组覆盖 URI 凭据，直接传递原始值，避免密码中的特殊字符被当作 URL 分隔符。
		if (databaseUsername !== undefined || databasePassword !== undefined) {
			connectionOptions.auth = { username: databaseUsername, password: databasePassword }
		}

		// 显式关闭 TLS 时忽略证书。私有 CA 可单独提供，双向认证需同时提供客户端证书和私钥。
		const tlsDisabled = uriParameters.get('tls') === 'false' || uriParameters.get('ssl') === 'false'
		if (!tlsDisabled) {
			const databaseTlsCa = process.env.MONGODB_TLS_CA_BASE64
			const databaseTlsCert = process.env.MONGODB_TLS_CERT_BASE64
			const databaseTlsKey = process.env.MONGODB_TLS_KEY_BASE64
			if (Boolean(databaseTlsCert) !== Boolean(databaseTlsKey)) {
				logging('ERROR', '创建数据库连接失败，MONGODB_TLS_CERT_BASE64 和 MONGODB_TLS_KEY_BASE64 必须同时提供', undefined, undefined, { recordingLogs: false })
				process.exit(1)
			}

			if (databaseTlsCa) {
				connectionOptions.ca = Buffer.from(databaseTlsCa, 'base64').toString('utf8')
			}
			if (databaseTlsCert && databaseTlsKey) {
				connectionOptions.cert = Buffer.from(databaseTlsCert, 'base64').toString('utf8')
				connectionOptions.key = Buffer.from(databaseTlsKey, 'base64').toString('utf8')
			}
		}

		mongoose.set('strictQuery', true) // 查询时忽略 schema 中没有定义的字段。
		await mongoose.connect(databaseUri, connectionOptions)

		// 用户 TOTP 认证集合需要提前注册，否则执行事务时会出错。
		mongoose.model(UserTotpAuthenticatorSchema.collectionName, UserTotpAuthenticatorSchema.schemaInstance)
		// 使用 secondaryPreferred 时，显式等待唯一索引建好再接收播放请求。
		await mongoose.model(VideoWatchRecordSchema.collectionName, VideoWatchRecordSchema.schemaInstance).createIndexes()
		// 默认优先读副本，Mongoose 会跳过自动建索引。接收赞踩请求前要显式建好每人每条目标的唯一索引。
		await mongoose.model(VideoCommentVoteSchema.collectionName, VideoCommentVoteSchema.schemaInstance).createIndexes()
		await mongoose.model(VideoVoteSchema.collectionName, VideoVoteSchema.schemaInstance).createIndexes()
		// 删除事务同时写原表和归档表，预先建好两边的索引，避免首次归档遇到建索引的写冲突。
		await mongoose.model(VideoCommentSchema.collectionName, VideoCommentSchema.schemaInstance).createIndexes()
		await mongoose.model(RemovedVideoCommentSchema.collectionName, RemovedVideoCommentSchema.schemaInstance).createIndexes()
		await mongoose.model(VideoSchema.collectionName, VideoSchema.schemaInstance).createIndexes()
		await mongoose.model(RemovedVideoSchema.collectionName, RemovedVideoSchema.schemaInstance).createIndexes()
		// 提前建好收藏夹的唯一索引，避免首次创建收藏夹的事务与建索引同时创建集合。
		await mongoose.model(FavoritesSchema.collectionName, FavoritesSchema.schemaInstance).createIndexes()

		console.info('MongoDB Cluster Connect successfully!\n')
	} catch {
		// 驱动异常可能包含连接凭据或重复键中的用户信息。
		logging('ERROR', '连接 MongoDB 或初始化索引失败', undefined, undefined, { recordingLogs: false })
		process.exit(1)
	}
}

/**
 * 向数据库中插入数据
 * @param data 被插入的数据
 * @param schema MongoDB Schema 对象
 * @param collectionName 数据即将插入的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param options 设置项
 * @returns 插入数据的状态和结果
 */
export const insertData2MongoDB = async <T>(data: T, schema: Schema<T>, collectionName: string, options?: DbPoolOptions): Promise< DbPoolResultsType<T & { _id: string }> > => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}
		void mongoModel.createIndexes().catch(error => {
			logging('ERROR', '创建数据库索引失败：', error, undefined, { recordingLogs: false })
		})
		const model = new mongoModel(data)

		const saved = await model.save(options)
		const result = { ...saved.toObject<T>(), _id: String(saved._id) }
		return { success: true, message: '数据插入成功', result: [result] }
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'insertData2MongoDB 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据插入失败，insertData2MongoDB 中发生错误：', error }
	}
}

/**
 * 条件查询插入：根据条件查询，如果无法查询到数据，则插入一条数据，如果能查询到数据，则什么也不做。（注意：查询条件与插入的数据是两个独立的变量，允许不一致）
 * @param where - 查询条件
 * @param insertData - 要插入的数据
 * @param schema - MongoDB Schema 对象
 * @param collectionName - 数据即将插入的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param options 传给 updateOne 的数据库选项，upsert 固定为 true
 * @returns 仅在 MongoDB 确认新插入一条记录时返回 success 为 true
 */
export const insertIfNotExist = async <T, TSchema extends Schema = Schema<T>>(
	where: QueryType<InferSchemaType<TSchema>>,
	insertData: T,
	schema: Schema<T> & TSchema,
	collectionName: string,
	options?: DbPoolOptions,
): Promise<UpdateResultType> => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}

		const { acknowledged, matchedCount, modifiedCount, upsertedCount } = await mongoModel.updateOne(
			where, { $setOnInsert: insertData }, { ...options, upsert: true },
		)
		const result = { acknowledged, matchedCount, modifiedCount }
		if (acknowledged && upsertedCount === 1) {
			return { success: true, message: '记录不存在则插入 - 数据插入成功', result }
		}
		if (acknowledged && matchedCount === 1) {
			return { success: false, message: '记录已存在', result }
		}
		const warningMessage = '记录不存在则插入 - 数据库未确认插入记录'
		logging('WARN', warningMessage, undefined, undefined, { recordingLogs: false })
		return { success: false, message: warningMessage, result }
	} catch (error) {
		if (options?.session) {
			throw error
		}
		const errorMessage = '记录不存在则插入 - 数据插入失败'
		logging('ERROR', errorMessage, error, undefined, { recordingLogs: false })
		throw { success: false, message: errorMessage, error }
	}
}

/**
 * 在 MongoDB 数据库中删除一条数据
 * @param where 查询条件
 * @param schema MongoDB Schema 对象
 * @param collectionName 删除数据时使用的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param options 设置项
 * @returns 删除状态和结果
 */
export const deleteOneDataFromMongoDB = async <T, TSchema extends Schema = Schema<T>>(
	where: QueryType<InferSchemaType<TSchema>>,
	schema: Schema<T> & TSchema,
	collectionName: string,
	options?: DbPoolOptions,
): Promise<DbPoolResultType<mongoose.mongo.DeleteResult>> => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}

		const result = await mongoModel.deleteOne(where, options)
		return { success: true, message: '数据查询成功', result }
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'deleteOneDataFromMongoDB 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据删除失败，deleteOneDataFromMongoDB 中发生错误：', error }
	}
}

/** 分页查询 */
type Pagination = {
	/** 当前在第几页 */
	page: number;
	/** 一页显示多少条 */
	pageSize: number;
}
/**
 * 在 MongoDB 数据库中查找数据
 * @param where 查询条件
 * @param select 投影（可以理解为 SQL 的 SELECT 子句）
 * @param schema MongoDB Schema 对象
 * @param collectionName 查询数据时使用的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param options 设置项
 * @param sort 查询结果的排序字段和方向
 * @param pagination 分页时使用的页码和每页条数
 * @returns 查询状态和结果
 */
export const selectDataFromMongoDB = async <T, TSchema extends Schema = Schema<T>>(
	where: QueryType<InferSchemaType<TSchema>>,
	select: SelectType<T>,
	schema: Schema<T> & TSchema,
	collectionName: string,
	options?: DbPoolOptions,
	sort?: OrderByType<T>,
	pagination?: Pagination,
): Promise<DbPoolResultsType<T>> => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}

		let pageSize = undefined
		let skip = 0
		if (pagination && pagination.page > 0 && pagination.pageSize > 0) {
			skip = (pagination.page - 1) * pagination.pageSize
			pageSize = pagination.pageSize
		}

		const documents = await mongoModel.find(where, select, options).sort(sort).skip(skip).limit(pageSize)
		const result = documents.map(document => document.toObject() as T)
		return { success: true, message: '数据查询成功', result }
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'selectDataFromMongoDB 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据查询失败，selectDataFromMongoDB 中发生错误：', error }
	}
}

/**
 * 在 MongoDB 数据库中使用 Aggregate 查找数据
 * @param schema MongoDB Schema 对象
 * @param collectionName 查询数据时使用的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param props 聚合查询的步骤
 * @param options 查询选项，可指定会话或读偏好。省略时沿用连接设置。
 * @returns 查询状态和结果
 */
export const selectDataByAggregateFromMongoDB = async <T>(schema: Schema<T>, collectionName: string, props: PipelineStage[], options?: DbPoolOptions): Promise<DbPoolResultsType<T>> => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}

		const result = await mongoModel.aggregate<T>(props, options)
		return { success: true, message: '数据聚合查询成功', result }
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'selectDataByAggregateFromMongoDB 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据聚合查询失败，selectDataByAggregateFromMongoDB 中发生错误：', error }
	}
}

/**
 * 批量更新 MongoDB 中所有匹配的记录
 * @param where 查询条件，所有匹配的记录都会被更新
 * @param update 需要更新的数据
 * @param schema MongoDB Schema 对象
 * @param collectionName 查询数据时使用的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param options 设置项
 * @returns 匹配数和实际修改数。未匹配到记录时返回失败。
 */
export const updateManyData4MongoDB = async <T, TSchema extends Schema = Schema<T>>(
	where: QueryType<InferSchemaType<TSchema>>,
	update: UpdateType<T>,
	schema: Schema<T> & TSchema,
	collectionName: string,
	options?: DbPoolOptions,
): Promise<UpdateResultType> => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}

		const updateResult = await mongoModel.updateMany(where, { $set: update }, options)
		const acknowledged = updateResult.acknowledged
		const matchedCount = updateResult.matchedCount
		const modifiedCount = updateResult.modifiedCount
		if (acknowledged && matchedCount > 0) {
			if (modifiedCount > 0) {
				return { success: true, message: '数据更新成功', result: { acknowledged, matchedCount, modifiedCount } }
			} else {
				logging('WARN', '已匹配到数据并尝试更新数据，但数据未（无需）更新，可能是因为数据更新前后的值相同', undefined, { where, update }, { recordingLogs: false })
				return { success: true, message: '尝试更新数据，但数据无需更新', result: { acknowledged, matchedCount, modifiedCount } }
			}
		} else {
			logging('WARN', '尝试更新数据，但更新失败，因为未匹配到到数据', undefined, { where, update }, { recordingLogs: false })
			return { success: false, message: '尝试更新数据，但更新失败，可能是未匹配到数据', result: { acknowledged, matchedCount, modifiedCount } }
		}
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'updateManyData4MongoDB 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据更新失败，updateManyData4MongoDB 中发生错误：', error }
	}
}

/** 普通字段和 $inc 使用 UpdateType 的类型约束，确保只有数值字段能自增。其他操作符沿用 Mongoose 的定义。 */
type MongoDBUpdateDocument<T> = UpdateType<T> & Omit<UpdateQueryKnownOnly<T>, '$inc'>

/**
 * 从数据库中寻找一条匹配的数据并更新，默认返回更新后的结果 // WARN 请在业务中避免查询条件匹配到多条数据，如果匹配到多条数据，则只会更新第一条，造成数据不匹配！
 * @param where 查询条件 // WARN 请在业务中避免查询条件匹配到多条数据，如果匹配到多条数据，则只会更新第一条，造成数据不匹配！
 * @param update 普通字段按 $set 赋值，也可以传入更新操作符（如 $inc）或根据记录当前值计算的更新管道。
 * @param schema MongoDB Schema 对象
 * @param collectionName 查询数据时使用的 MongoDB 集合的名字（输入单数名词会自动创建该名词的复数形式的集合名）
 * @param options 查询选项。returnDocument 默认为 after，返回写入后的记录。设为 before 则返回这次写入前的记录。projection 指定返回哪些字段。
 * @param options.upsert 找不到匹配记录时是否插入。默认返回失败，显式设为 true 才会插入新记录。
 * @returns 写入结果。若本次插入新记录且选择 before，success 为 true，result 为空。
 */
export const findOneAndUpdateData4MongoDB = async <T, TSchema extends Schema = Schema<T>>(
	where: QueryType<InferSchemaType<TSchema>>,
	update: MongoDBUpdateDocument<T> | UpdateWithAggregationPipeline,
	schema: Schema<T> & TSchema,
	collectionName: string,
	options?: DbPoolOptions & { upsert?: boolean; returnDocument?: 'before' | 'after'; projection?: SelectType<T> },
): Promise<DbPoolResultType<T>> => {
	try {
		let mongoModel: Model<T>
		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model<T>(collectionName, schema)
		}

		// 单独用 select 设置返回字段，避免 Mongoose 重复合并投影时丢掉 _id: 0。
		const { projection, upsert = false, returnDocument = 'after', ...queryOptions } = options ?? {}
		const updateResult = (await mongoModel.findOneAndUpdate(where, update, {
			...queryOptions,
			upsert,
			returnDocument,
		}).select(projection))?.toObject() as T

		if (updateResult) {
			return { success: true, message: '数据更新成功', result: updateResult }
		} else if (!upsert) {
			return { success: false, message: '未匹配到可更新的记录' }
		} else if (returnDocument === 'before') {
			return { success: true, message: '数据已插入，没有更新前的记录' }
		} else {
			logging('ERROR', '数据更新失败，没有找到返回结果', undefined, { where, update }, { recordingLogs: false })
			return { success: false, message: '数据更新失败，没有找到返回结果' }
		}
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'findOneAndUpdateData4MongoDB 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据更新失败，findOneAndUpdateData4MongoDB 中发生错误：', error }
	}
}

/**
 * 统计符合条件的记录。
 * @param where 统计条件
 * @param schema 记录的 MongoDB Schema
 * @param collectionName 集合名
 * @param options 读偏好、会话或统计数量上限
 * @returns 匹配的数量，设置上限时最多返回该值
 */
export const countDataFromMongoDB = async <T, TSchema extends Schema = Schema<T>>(
	where: QueryType<InferSchemaType<TSchema>>,
	schema: Schema<T> & TSchema,
	collectionName: string,
	options?: DbPoolOptions & { limit?: number },
): Promise<DbPoolResultType<number>> => {
	try {
		const mongoModel: Model<T> = mongoose.models[collectionName] ?? mongoose.model<T>(collectionName, schema)
		const count = await mongoModel.countDocuments(where, options)
		return { success: true, message: '数据计数成功', result: count }
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', '统计数据失败', error, undefined, { recordingLogs: false })
		throw { success: false, message: '数据计数失败', error }
	}
}

/**
 * 创建或获取自增序列的下一个值，并自增
 * // WARN 请调用 SequenceValueService 的 getNextSequenceValueEjectService 方法或 getNextSequenceValueService 方法来获取自增值，而不是直接调用 Pool 层
 * @param sequenceId 自增序列的 key
 * @param sequenceDefaultNumber 序列的初始值，默认：0，如果序列已创建，则无效，该值可以为负数
 * @param sequenceStep 序列的步长，默认：1，每次调用该方法时可以指定不同的步长，该值可以为负数
 * @param options 设置项
 * @returns 查询状态和结果，应为自增序列的下一个值
 */
export const getNextSequenceValuePool = async (sequenceId: string, sequenceDefaultNumber: number = 0, sequenceStep: number = 1, options?: DbPoolOptions): Promise< DbPoolResultType<number> > => {
	try {
		const { collectionName, schemaInstance } = SequenceValueSchema
		type Schema = InferSchemaType<typeof schemaInstance>
		let mongoModel: Model<Schema>

		// 检查模型是否已存在
		if (mongoose.models[collectionName]) {
			mongoModel = mongoose.models[collectionName]
		} else {
			mongoModel = mongoose.model(collectionName, schemaInstance)
		}

		let sequenceDocument = await mongoModel.findOne({ _id: sequenceId }, null, options)
		if (!sequenceDocument) {
			sequenceDocument = await mongoModel.findOneAndUpdate(
				{ _id: sequenceId },
				{ $inc: { sequenceValue: sequenceDefaultNumber } }, // 当文档首次创建时，通过设置步长的方式设置初始值
				{ upsert: true, new: true, ...options },
			)
		} else {
			sequenceDocument = await mongoModel.findOneAndUpdate(
				{ _id: sequenceId },
				{ $inc: { sequenceValue: sequenceStep } }, // 当文档已存在时，只增加一倍步长
				{ new: true, ...options },
			)
		}
		if (sequenceDocument.sequenceValue !== undefined) {
			return { success: true, message: '自增 ID 查询成功', result: sequenceDocument.sequenceValue as number }
		} else {
			logging('ERROR', '自增 ID 查询结果为空：', undefined, undefined, { recordingLogs: false })
			throw { success: false, message: '自增 ID 查询结果为空' }
		}
	} catch (error) {
		if (options?.session) {
			throw error
		}
		logging('ERROR', 'getNextSequenceValuePool 发生错误', error, undefined, { recordingLogs: false })
		throw { success: false, message: '自增 ID 查询时发生错误', error }
	}
}

/**
 * 检查多条记录的查询是否成功并包含结果数组
 * @param result 被测试的查询结果
 * @returns 查询失败或结果不是数组时返回 true，查询成功且结果为数组（包括空数组）时返回 false
 */
export const isQueryResultsEmpty = (result: DbPoolResultsType<unknown>): boolean => {
	try {
		return !result || !result.success || !result.result || !Array.isArray(result.result) || result.result.length < 0
	} catch (error) {
		logging('ERROR', '检查查询结果是否为空数组时发生错误', error, { })
		return true
	}
}

/**
 * 检查单条记录的查询是否取得含有字段的对象
 * @param result 被测试的查询结果
 * @returns 查询失败、结果不是对象或没有可枚举的自有字符串属性时返回 true
 */
export const isQueryResultEmpty = (result: DbPoolResultType<unknown>): boolean => {
	try {
		return !result || !result.success || !result.result || !(typeof result.result === 'object') || Object.keys(result.result).length === 0
	} catch (error) {
		logging('ERROR', '检查查询结果是否为空对象时发生错误', error, { })
		return true
	}
}
