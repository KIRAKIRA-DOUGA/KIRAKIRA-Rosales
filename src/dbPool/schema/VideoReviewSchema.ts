import { InferSchemaType, Schema } from 'mongoose'

export const reviewStatuses = ['pending', 'approved', 'rejected'] as const
export const revisionStatuses = ['pending', 'rejected'] as const
export const highlightStances = ['approve', 'reject', 'lock', 'neutral'] as const
export type HighlightStance = typeof highlightStances[number]
export type ReviewReason = {
	reasonCodes?: string[];
	reasonSnapshot?: Record<string, Record<string, string>>;
	reasonDetail?: string;
}

export const reviewReasonSchema = new Schema({
	reasonCodes: { type: [String], default: undefined },
	reasonSnapshot: Schema.Types.Mixed,
	reasonDetail: String,
}, { _id: false })

export const rejectionFields = {
	rejectReasonCodes: { type: [String], default: undefined },
	rejectReasonSnapshot: Schema.Types.Mixed,
	rejectReasonDetail: String,
	rejectedAt: Number,
	rejectedByUUID: String,
}

export const VideoReviewClaimSchema = {
	collectionName: 'video-review-claims',
	schemaInstance: new Schema({
		claimId: { type: String, required: true, unique: true },
		adminUUID: { type: String, required: true, unique: true },
		videoId: { type: Number, required: true, unique: true },
		claimedAt: { type: Number, required: true },
		expiresAt: { type: Number, required: true },
		maxExpiresAt: { type: Number, required: true },
		purgeAt: { type: Date, required: true, expires: 0 },
	}),
}

VideoReviewClaimSchema.schemaInstance.index({ expiresAt: 1 })

const decisionFields = new Schema({
	target: { type: String, required: true },
	result: { type: String, enum: ['approve', 'reject'], required: true },
	reason: reviewReasonSchema,
}, { _id: false })

export const VideoReviewLogSchema = {
	collectionName: 'video-review-logs',
	schemaInstance: new Schema({
		videoId: { type: Number, required: true },
		action: { type: String, required: true },
		operatorUUID: { type: String, required: true },
		operatorUid: Number,
		reviewVersion: { type: Number, required: true },
		claimId: String,
		highlightSessionId: String,
		requestId: String,
		reason: reviewReasonSchema,
		decisions: { type: [decisionFields], default: undefined },
		highlightDurationMs: Number,
		createdAt: { type: Number, required: true },
	}),
}
VideoReviewLogSchema.schemaInstance.index({ videoId: 1, createdAt: -1 })
VideoReviewLogSchema.schemaInstance.index({ action: 1, createdAt: -1 })

export const VideoHighlightCommentSchema = {
	collectionName: 'video-highlight-comments',
	schemaInstance: new Schema({
		videoId: { type: Number, required: true },
		highlightSessionId: { type: String, required: true },
		authorUUID: { type: String, required: true },
		authorUid: Number,
		stance: { type: String, enum: highlightStances, required: true },
		content: { type: String, required: true },
		createdAt: { type: Number, required: true },
	}),
}
VideoHighlightCommentSchema.schemaInstance.index({ videoId: 1, highlightSessionId: 1, createdAt: -1 })
VideoHighlightCommentSchema.schemaInstance.index({ videoId: 1, createdAt: -1 })

export const ReviewReasonTemplateSchema = {
	collectionName: 'video-review-reason-templates',
	schemaInstance: new Schema({
		code: { type: String, required: true, unique: true },
		texts: { type: Schema.Types.Mixed, required: true },
		enabled: { type: Boolean, required: true },
	}),
}

export const VideoReviewRequestSchema = {
	collectionName: 'video-review-requests',
	schemaInstance: new Schema({
		operatorUUID: { type: String, required: true },
		action: { type: String, required: true },
		requestId: { type: String, required: true },
		bodyHash: { type: String, required: true },
		response: { type: Schema.Types.Mixed, required: true },
		expiresAt: { type: Date, required: true, expires: 0 },
	}),
}
VideoReviewRequestSchema.schemaInstance.index({ operatorUUID: 1, action: 1, requestId: 1 }, { unique: true })

export type VideoReviewClaim = InferSchemaType<typeof VideoReviewClaimSchema.schemaInstance>
export type VideoReviewLog = InferSchemaType<typeof VideoReviewLogSchema.schemaInstance>
export type VideoHighlightComment = InferSchemaType<typeof VideoHighlightCommentSchema.schemaInstance>
export type ReviewReasonTemplate = InferSchemaType<typeof ReviewReasonTemplateSchema.schemaInstance>
export type VideoReviewRequest = InferSchemaType<typeof VideoReviewRequestSchema.schemaInstance>
