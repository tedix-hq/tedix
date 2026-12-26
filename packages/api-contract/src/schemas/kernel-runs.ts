import * as z from "zod";
import { TediRuntimeRefSchema } from "./cognitive-runtime";
import { TediRunStatusSchema } from "./cognitive-runtime-enums";
import { KernelPricingEvidenceSchema } from "./cost-provenance";

const RuntimeMetadataSchema = z.record(z.string(), z.unknown());

/**
 * Compact per-run token usage surfaced in the run-set summary.
 * All fields are nullable — absent means the provider did not report it.
 * `totalTokens` is the sum of `inputTokens + outputTokens` (null when either
 * is unavailable). `costUsd` derives from model pricing in the kernel turn body.
 * Fail-soft: the entire field is omitted when no usage data was recorded
 * (delegated tedi runs, non-kernel turns, or pre-migration runs).
 */
export const HomeRunUsageSchema = z.object({
	pricing: KernelPricingEvidenceSchema.nullable().describe(
		"Null for historical or non-inference results without immutable attempt evidence; never interpreted as a known zero.",
	),
	inputTokens: z.number().nullable(),
	outputTokens: z.number().nullable(),
	reasoningTokens: z
		.number()
		.nullable()
		.describe("Null when the provider does not report reasoning token usage"),
	totalTokens: z.number().nullable(),
	costUsd: z.number().nullable(),
});
export type HomeRunUsage = z.infer<typeof HomeRunUsageSchema>;

/**
 * Tedix credits recorded for one delegated run's own model calls. Omitted
 * until settlement has recorded a credit consumption for the child run; absent
 * is never a known zero.
 */
export const HomeRunSettledChargeSchema = z.object({
	credits: z.number().int().nonnegative().safe(),
	chargeCount: z.number().int().positive(),
});
export type HomeRunSettledCharge = z.infer<typeof HomeRunSettledChargeSchema>;

export const HomeRunSchema = z.object({
	id: z.string(),
	organizationId: z.string(),
	conversationId: z.string(),
	status: TediRunStatusSchema,
	inputMessageId: z.string().optional(),
	outputMessageId: z.string().nullable().optional(),
	delegatedTediId: z.string().nullable().optional(),
	childRunId: z.string().nullable().optional(),
	runtime: TediRuntimeRefSchema.optional(),
	startedAt: z.string().nullable().optional(),
	completedAt: z.string().nullable().optional(),
	timeoutAt: z.string().nullable().optional(),
	createdAt: z.string(),
	updatedAt: z.string().nullable().optional(),
	progress: z
		.object({
			current: z.number().int().min(0).max(100),
			total: z.number().int().positive().default(100),
			detail: z.string().nullable().optional(),
			label: z.string(),
		})
		.optional(),
	/**
	 * Per-run token usage from the kernel route-planner LLM call.
	 * Present on completed kernel turns; omitted when no usage was recorded
	 * (delegated/queued runs, fail-soft turns, or pre-migration run rows).
	 */
	usage: HomeRunUsageSchema.optional(),
	/** The delegated child run's own Tedix credits, once any have settled. */
	settledCharge: HomeRunSettledChargeSchema.optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type HomeRun = z.infer<typeof HomeRunSchema>;

export const HomeRunDetailSchema = HomeRunSchema.extend({
	status: z.union([TediRunStatusSchema, z.literal("partial")]),
});
export type HomeRunDetail = z.infer<typeof HomeRunDetailSchema>;

export const HomeApprovalMirrorSchema = z.object({
	id: z.string(),
	parentConversationId: z.string(),
	childRunId: z.string(),
	approvalRequestId: z.string(),
	delegatedTediId: z.string().nullable().optional(),
	status: z.enum(["pending", "escalated"]),
	blockedAt: z.string(),
	escalateAt: z.number().int(),
	escalatedAt: z.string().nullable().optional(),
});
export type HomeApprovalMirror = z.infer<typeof HomeApprovalMirrorSchema>;

export const HomeRunSetSchema = z.object({
	organizationId: z.string(),
	conversationId: z.string(),
	activeRunIds: z.array(z.string()),
	runs: z.array(HomeRunSchema),
	// Omitted for a complete response. Unavailable means the page itself
	// could not be read; partial means some enrichment is missing or stale.
	readStatus: z.enum(["partial", "unavailable"]).optional(),
	// Absent for compact summary responses or when the rebuildable approval projection cannot be read.
	approvalMirrors: z.record(z.string(), HomeApprovalMirrorSchema).optional(),
	updatedAt: z.string().nullable().optional(),
	metadata: RuntimeMetadataSchema.optional(),
});
export type HomeRunSet = z.infer<typeof HomeRunSetSchema>;

export const ReadHomeRunSetInputSchema = z.object({
	organizationId: z.string().optional(),
	conversationId: z.string(),
	limit: z.number().int().positive().max(100).optional(),
	/**
	 * Zero-based row offset into the conversation's runs, newest-first
	 * (`updatedAt DESC`). Default 0 — callers that omit it page the head exactly
	 * as before. Paired with `limit` it lets the Home cockpit fetch a small fast
	 * first page (offset 0) at SSR time and backfill the remaining runs
	 * client-side, page by page, so a heavy workspace paints full Home data fast
	 * instead of degrading at the SSR read timeout.
	 */
	offset: z.number().int().nonnegative().optional(),
	/**
	 * Compact projection for agent context budgets: omits
	 * per-run `metadata` bags and the `approvalMirrors` rendering projection,
	 * keeping run identity, status, timing, progress, and usage. Cockpit/SSR
	 * callers keep the full shape by omitting this.
	 */
	summary: z.boolean().optional(),
	/** Set false for live membership polling that never displays billing. */
	includeSettledCharges: z.boolean().optional(),
});
export type ReadHomeRunSetInput = z.infer<typeof ReadHomeRunSetInputSchema>;

export const ReadHomeConversationChargesInputSchema = z.object({
	organizationId: z.string().optional(),
	conversationId: z.string(),
});

/**
 * Tedix credits recorded for a conversation's runs (and their delegated child
 * runs): what the conversation used from the organization's credit pool.
 * Unsettled usage is not counted; `chargeCount` 0 means nothing has settled
 * yet.
 */
export const HomeConversationChargesSchema = z.object({
	credits: z.number().int().nonnegative().safe(),
	chargeCount: z.number().int().nonnegative(),
	runCount: z.number().int().nonnegative(),
});
export type HomeConversationCharges = z.infer<
	typeof HomeConversationChargesSchema
>;
