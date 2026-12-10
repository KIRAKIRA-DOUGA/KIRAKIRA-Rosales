import 'dotenv/config'
import cors from '@koa/cors'
import fs from 'fs'
import https from 'https'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'
import { connectMongoDBCluster } from './dbPool/DbClusterPool.js'
import elasticsearchMiddleware, { elasticsearchClient } from './middleware/elasticsearchMiddleware.js'
import router from './route/router.js'
import { parseInteger } from './common/ValidTool.js'
import { startCarbonScheduler } from './service/CarbonScheduler.js'
import { startVideoAssetReclamationService } from './service/VideoAssetReclamationService.js'
import { startVideoSearchSyncService } from './service/VideoSearchSyncService.js'
import { startVideoReviewMonitor } from './service/VideoReviewMonitor.js'
import { logging } from './service/loggingService.js'

const SERVER_PORT = process.env.SERVER_PORT ? parseInteger(process.env.SERVER_PORT) : 30000 // 从环境变量中获取端口号，如果没获取到，则使用 30000
const SERVER_LISTEN_HOST = process.env.SERVER_LISTEN_HOST || undefined
const SERVER_ENV = process.env.SERVER_ENV

const app = new Koa()
const allowedOrigins = new Set((process.env.CORS_ALLOWED_ORIGINS ?? '').split(',').map(origin => origin.trim()).filter(Boolean))

// 配置程序 // WARN 注意：顺序很重要
app
	.use(cors({
		origin: ctx => allowedOrigins.has(ctx.get('Origin')) ? ctx.get('Origin') : '',
		credentials: true, // 允许跨域，并且允许保存跨域的 Cookie
	}))
	.use(elasticsearchMiddleware) // 为 ctx 附加 elasticsearchClient（elasticsearch 集群连接客户端）属性
	.use(bodyParser()) // 解析请求体
	.use(router.routes()) // 使用 koa-router
	.use(router.allowedMethods()) // 自动处理 405 / 501，返回可以接受的 HTTP 方法

// 连接 MongoDB
await connectMongoDBCluster().catch(error => {
	logging('ERROR', '无法连接到 MongoDB', error, undefined, { recordingLogs: false })
	process.exit()
})

const logLevel = process.env.LOG_LEVEL
console.info(`Set log level to: '${logLevel}'`)

// 开发环境从文件读取自签名证书，其他环境从环境变量读取证书。
const tlsOptions = SERVER_ENV && SERVER_ENV !== 'dev'
	? { key: process.env.SSL_KEY || '', cert: process.env.SSL_CERT || '' }
	: {
		key: fs.readFileSync('src/ssl/key.pem', 'utf8'),
		cert: fs.readFileSync('src/ssl/cert.pem', 'utf8'),
	}
const server = https.createServer(tlsOptions, app.callback())
const stopCarbonScheduler = startCarbonScheduler()
server.once('close', stopCarbonScheduler)
const stopVideoSearchSync = startVideoSearchSyncService(elasticsearchClient)
server.once('close', stopVideoSearchSync)
server.once('close', startVideoReviewMonitor())
if (process.env.VIDEO_ASSET_RECLAMATION_ENABLED === 'true') {
	const stopVideoAssetReclamation = startVideoAssetReclamationService()
	server.once('close', stopVideoAssetReclamation)
}
server.listen(SERVER_PORT, SERVER_LISTEN_HOST)
console.info(`KIRAKIRA-Rosales is running at https://localhost:${SERVER_PORT} \n`)
