import * as z from "zod";
import { JsonValueSchema } from "./common";
import {
	KernelPricingEvidenceSchema,
	TelemetryBillingTypeSchema,
} from "./cost-provenance";
import { WorkstationProfileIdSchema } from "./workstation-profile";

export const BodyExecutionStatusSchema = z.enum([
	"completed",
	"failed",
	"canceled",
	"timed_out",
	"blocked",
]);
export type BodyExecutionStatus = z.infer<typeof BodyExecutionStatusSchema>;

export const BodyExecutionErrorKindSchema = z.enum([
	"model",
	"tool",
	"approval",
	"timeout",
	"runtime",
	"policy",
	"unknown",
]);
export type BodyExecutionErrorKind = z.infer<
	typeof BodyExecutionErrorKindSchema
>;

export const BodyExecutionWorkstationSchema = z.object({
	profileId: WorkstationProfileIdSchema,
	workstationId: z.string(),
	leaseId: z.string().nullable().default(null),
	sessionId: z.string().nullable().default(null),
	participantIds: z.array(z.string()).default([]),
});
export type BodyExecutionWorkstation = z.infer<
	typeof BodyExecutionWorkstationSchema
>;

/**
 * Canonical, body-neutral per-turn token usage. Every body turn result carries
 * this object (the {@link BodyExecutionResultSchema}.usage invariant); the
 * kernel route planner ({@link ../routers/kernel/route-planner KernelRouteUsage})
 * and the isolate step telemetry both project onto it.
 *
 * USAGE INVARIANT (modeled on a comparable per-executor usage test pattern): each field
 * is `null` when the provider DID NOT report it. `null` means "unavailable" and
 * MUST NOT be fabricated as `0` — a real `0` (e.g. zero cache reads) is a
 * distinct, meaningful value. Callers that sum usage treat `null` as absent, not
 * zero, so a turn with no telemetry never reports a misleading zero-token count.
 */
export const BodyExecutionUsageSchema = z.object({
	provider: z.string().nullable(),
	model: z.string().nullable(),
	inputTokens: z.number().nullable(),
	outputTokens: z.number().nullable(),
	reasoningTokens: z
		.number()
		.nullable()
		.describe("Null when the provider does not report reasoning token usage"),
	cacheReadTokens: z.number().nullable(),
	cacheWriteTokens: z.number().nullable(),
});
export type BodyExecutionUsage = z.infer<typeof BodyExecutionUsageSchema>;

/**
 * Runtime-neutral result envelope every certified body turn must emit. Modeled
 * on a comparable AdapterExecutionResult pattern, but with Tedix canonical ids
 * above body-local session/runtime details.
 */
export const BodyExecutionResultSchema = z.object({
	id: z.string(),
	bodyKind: z.string(),
	status: BodyExecutionStatusSchema,
	runId: z.string(),
	tediId: z.string().nullable(),
	orgId: z.string().nullable(),
	conversationId: z.string().nullable(),
	sessionKey: z.string().nullable(),
	harnessVersionId: z.string().nullable(),
	traceBundleId: z.string().nullable(),
	workstation: BodyExecutionWorkstationSchema.nullable().default(null),
	startedAt: z.string(),
	endedAt: z.string().nullable(),
	durationMs: z.number().nullable(),
	summary: z.string().nullable(),
	structuredResult: z.record(z.string(), JsonValueSchema).nullable(),
	error: z
		.object({
			kind: BodyExecutionErrorKindSchema,
			message: z.string(),
			retryable: z.boolean(),
		})
		.nullable(),
	usage: BodyExecutionUsageSchema,
	cost: z.object({
		pricing: KernelPricingEvidenceSchema.nullable().describe(
			"Null for historical or non-inference results without immutable attempt evidence; never interpreted as a known zero.",
		),
		billingType: TelemetryBillingTypeSchema,
		biller: z.string().nullable(),
		modelCostUsd: z.number().nullable(),
		toolCostUsd: z.number().nullable(),
		totalCostUsd: z.number().nullable(),
	}),
	session: z.object({
		beforeRef: z.string().nullable(),
		afterRef: z.string().nullable(),
		adapterSessionRef: z.string().nullable(),
		clearSession: z.boolean(),
	}),
	approvalIds: z.array(z.string()),
	artifactIds: z.array(z.string()),
	runtimeServices: z.array(z.string()),
});
export type BodyExecutionResult = z.infer<typeof BodyExecutionResultSchema>;
