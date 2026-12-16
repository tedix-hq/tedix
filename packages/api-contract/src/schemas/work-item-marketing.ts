import * as z from "zod";
import { OwnedChannelAuthorizationReceiptSchema } from "./mcp-governance";

/**
 * Owner/admin user steering input for a bounded CMO-owned blog campaign. The server adds
 * every invariant field in the strict receipt; callers only choose the
 * campaign, exact draft ids, and expiry.
 */
export const AuthorizeOwnedChannelInputSchema = z
	.object({
		id: z.uuid(),
		campaignKey: OwnedChannelAuthorizationReceiptSchema.shape.campaignKey,
		contentIds: OwnedChannelAuthorizationReceiptSchema.shape.contentIds,
		validUntil: OwnedChannelAuthorizationReceiptSchema.shape.validUntil,
	})
	.strict();
export type AuthorizeOwnedChannelInput = z.infer<
	typeof AuthorizeOwnedChannelInputSchema
>;

export const RevokeOwnedChannelInputSchema = z
	.object({
		id: z.uuid(),
		campaignKey: OwnedChannelAuthorizationReceiptSchema.shape.campaignKey,
		reason: z.string().trim().min(1).max(2_000),
	})
	.strict();
export type RevokeOwnedChannelInput = z.infer<
	typeof RevokeOwnedChannelInputSchema
>;

export const MarketingMetricSnapshotSchema = z
	.object({
		impressions: z.number().int().nonnegative().optional(),
		searchImpressions: z.number().int().nonnegative().optional(),
		clicks: z.number().int().nonnegative().optional(),
		searchClicks: z.number().int().nonnegative().optional(),
		organicSessions: z.number().int().nonnegative().optional(),
		engagedSessions: z.number().int().nonnegative().optional(),
		signups: z.number().int().nonnegative().optional(),
	})
	.strict();
export type MarketingMetricSnapshot = z.infer<
	typeof MarketingMetricSnapshotSchema
>;

/**
 * CMO-only receipt recorded after the CMS mutation and independent readback.
 * The server re-resolves the exact owned-channel grant and creates the delayed
 * 7/28/90-day checkpoints; the caller cannot choose their ids or due dates.
 */
export const RecordOwnedChannelPublishInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		campaignKey: z.string().trim().min(1).max(128),
		contentId: z.string().trim().min(1).max(200),
		slug: z.string().trim().min(1).max(300),
		publicUrl: z.url().max(2_000),
		beforeRev: z.string().trim().min(1).max(300),
		afterRev: z.string().trim().min(1).max(300),
		beforeStatus: z.string().trim().min(1).max(100),
		afterStatus: z.literal("published"),
		publishedAt: z.iso.datetime({ offset: true }),
		hypothesis: z.string().trim().min(1).max(2_000),
		baseline: MarketingMetricSnapshotSchema,
		sourceUrls: z.array(z.url().max(2_000)).max(20).default([]),
		rollbackArtifactRef: z.string().trim().min(1).max(2_000),
		evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).min(2).max(30),
	})
	.strict();
export type RecordOwnedChannelPublishInput = z.infer<
	typeof RecordOwnedChannelPublishInputSchema
>;

export const RecordDemandQualificationInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		status: z.enum(["qualified", "disqualified"]),
		evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).min(1).max(30),
		summary: z.string().trim().min(1).max(2_000),
	})
	.strict();
export type RecordDemandQualificationInput = z.infer<
	typeof RecordDemandQualificationInputSchema
>;

export const MarketingEvaluationOutcomeSchema = z.enum([
	"observed",
	"zero",
	"unavailable",
]);

export const RecordMarketingEvaluationInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z.uuid(),
		outcomeStatus: MarketingEvaluationOutcomeSchema,
		observed: MarketingMetricSnapshotSchema,
		evidenceRefs: z.array(z.string().trim().min(1).max(2_000)).min(1).max(30),
		qualifiedDemandWorkItemIds: z
			.array(z.uuid())
			.max(100)
			.default([])
			.refine((ids) => new Set(ids).size === ids.length, {
				message: "qualifiedDemandWorkItemIds must be unique",
			}),
		summary: z.string().trim().min(1).max(2_000),
		unavailableReason: z.string().trim().min(1).max(1_000).optional(),
		ownerAttention: z
			.object({
				kind: z.enum(["taste", "purpose", "authority"]),
				question: z.string().trim().min(1).max(500),
			})
			.strict()
			.optional(),
	})
	.strict()
	.superRefine((value, context) => {
		if (value.outcomeStatus === "unavailable" && !value.unavailableReason) {
			context.addIssue({
				code: "custom",
				path: ["unavailableReason"],
				message: "unavailableReason is required for unavailable outcomes",
			});
		}
		if (value.outcomeStatus !== "unavailable" && value.unavailableReason) {
			context.addIssue({
				code: "custom",
				path: ["unavailableReason"],
				message: "unavailableReason is only valid for unavailable outcomes",
			});
		}
	});
export type RecordMarketingEvaluationInput = z.infer<
	typeof RecordMarketingEvaluationInputSchema
>;

export const ReviewMarketingEvaluationInputSchema = z
	.object({
		id: z.uuid(),
		accepted: z.boolean(),
		expectedResultObservedAt: z.iso.datetime(),
		evidenceRef: z.string().trim().min(1).max(2_000),
		summary: z.string().trim().min(1).max(2_000),
	})
	.strict();
export type ReviewMarketingEvaluationInput = z.infer<
	typeof ReviewMarketingEvaluationInputSchema
>;
