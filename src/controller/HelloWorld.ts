import { koaCtx, koaNext } from '../type/koaTypes.js'

/**
 * 根据查询参数 something 写入问候语
 * @param ctx 当前请求的 Koa 上下文
 * @param next 后续中间件
 */
export const helloWorld = async (ctx: koaCtx, next: koaNext): Promise<void> => {
	const something = ctx.query.something
	ctx.body = something === 'Beautiful' ? 'Hello Beautiful World' : 'Hello World'
	await next()
}
