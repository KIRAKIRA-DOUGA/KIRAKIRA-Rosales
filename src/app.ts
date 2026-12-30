import 'dotenv/config'
import cors from '@koa/cors'
import fs from 'fs'
import https from 'https'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import { connectMongoDBCluster } from './dbPool/DbClusterPool.js'
import { VideoWatchRecordModel } from './dbPool/schema/VideoWatchRecordSchema.js'
import elasticsearchMiddleware from './middleware/elasticsearchMiddleware.js'
import router from './route/router.js'
import { parseInteger } from './common/ValidTool.js'
import { logging } from './service/loggingService.js'

const SERVER_PORT = process.env.SERVER_PORT ? parseInteger(process.env.SERVER_PORT) : 30000 // 从环境变量中获取端口号，如果没获取到，则使用 30000
const SERVER_ENV = process.env.SERVER_ENV

const app = new Koa()

// 配置程序 // WARN 注意：顺序很重要
app
	.use(elasticsearchMiddleware) // 为 ctx 附加 elasticsearchClient（elasticsearch 集群连接客户端）属性
	.use(bodyParser()) // 解析请求体
	.use(router.routes()) // 使用 koa-router
	.use(router.allowedMethods()) // 自动处理 405 / 501，返回可以接受的 HTTP 方法
	.use(cors({
		credentials: true, // 允许跨域，并且允许保存跨域的 Cookie
	}))

try {
	await connectMongoDBCluster()
	// 默认优先读副本，必须在接收请求前显式建好每日观看记录的唯一索引。
	await VideoWatchRecordModel.createIndexes()
} catch (error) {
	logging('ERROR', '连接 MongoDB 或创建观看记录索引失败', error, undefined, { recordingLogs: false })
	process.exit(1)
}

const logLevel = process.env.LOG_LEVEL
console.info(`Set log level to: '${logLevel}'`)

// 配置证书
if (SERVER_ENV && SERVER_ENV !== 'dev') { // dev 环境，使用自签名证书，非开发环境，从环境变量中读取证书
	const SSL_KEY = process.env.SSL_KEY || ''
	const SSL_CERT = process.env.SSL_CERT || ''
	https.createServer({
		key: SSL_KEY,
		cert: SSL_CERT,
	}, app.callback()).listen(SERVER_PORT)
} else { // 开发环境，使用自签名证书
	https.createServer({
		key: fs.readFileSync('src/ssl/key.pem', 'utf8'),
		cert: fs.readFileSync('src/ssl/cert.pem', 'utf8'),
	}, app.callback()).listen(SERVER_PORT)
}
console.info(`KIRAKIRA-Rosales is running at https://localhost:${SERVER_PORT} \n`)
