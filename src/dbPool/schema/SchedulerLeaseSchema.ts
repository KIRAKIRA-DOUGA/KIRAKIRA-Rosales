import { Schema } from 'mongoose'

const schema = {
	/** 调度器名称，每个名称只允许存在一个租约 */
	name: { type: String, required: true, unique: true },
	/** 持有租约的 Rosales 实例 */
	ownerId: { type: String, required: true },
	/** 租约过期时间，Unix epoch 毫秒 */
	leaseUntil: { type: Number, required: true },
}

export const SchedulerLeaseSchema = {
	schema,
	collectionName: 'scheduler-leases',
	schemaInstance: new Schema(schema),
}
