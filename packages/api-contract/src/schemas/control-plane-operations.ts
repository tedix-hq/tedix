import * as z from "zod";
import { ControlPlaneDiffEntrySchema } from "./control-plane";
import { TediCronSyncResponseSchema } from "./tedi";

export const PlatformCronFreshnessStateSchema = z.enum([
	"healthy",
	"running",
	"failed",
	"stale",
	"missing",
	"disabled",
]);

export const PlatformCronHealthSchema = z.object({
	id: z.string(),
	cron: z.string(),
	enabled: z.boolean(),
	optOutReason: z.string().nullable(),
	state: PlatformCronFreshnessStateSchema,
	attention: z.boolean(),
	nextExpectedAt: z.string().nullable(),
	freshnessGraceMinutes: z.number(),
	/** Durable replay boundary, also readable while a tick is running or failed. */
	replayCheckpointAt: z.string().nullable().optional(),
	latest: z
		.object({
			id: z.string(),
			status: z.enum(["running", "success", "failure"]),
			scheduledAt: z.string(),
			startedAt: z.string(),
			finishedAt: z.string().nullable(),
			durationMs: z.number().nullable(),
			affectedRowCounts: z.record(z.string(), z.number()),
			error: z.string().nullable(),
		})
		.nullable(),
	/** Latest terminal timestamps among receipts scheduled in the last 24 hours. */
	lastSuccessAt: z.string().nullable(),
	lastFailureAt: z.string().nullable(),
	countsLast24h: z.object({
		running: z.number(),
		success: z.number(),
		failure: z.number(),
	}),
	evidenceUrl: z.url(),
});

export const PlatformCronHealthResponseSchema = z.object({
	generatedAt: z.string(),
	attentionCount: z.number(),
	schedules: z.array(PlatformCronHealthSchema),
	/** Platform-wide dispatcher liveness: no tenant data, only two timestamps and their ages. */
	dispatcher: z
		.object({
			lastAdmissionAt: z.string().nullable(),
			lastTrackerActionAt: z.string().nullable(),
			admissionAgeSeconds: z.number().nullable(),
			trackerAgeSeconds: z.number().nullable(),
		})
		.optional(),
});

export const RevisionPublicationMetadataSchema = z.object({
	expectedVersion: z
		.number()
		.int()
		.positive()
		.optional()
		.describe(
			"Expected current family-head version for compare-and-swap publication.",
		),
	changeSummary: z
		.string()
		.min(1)
		.max(500)
		.optional()
		.describe("Human-readable reason retained with the immutable revision."),
});

export const RevisionDiffOutputSchema = z.object({
	fromRevisionId: z.string(),
	toRevisionId: z.string(),
	changes: z.array(ControlPlaneDiffEntrySchema),
});

export const RevisionRollbackInputSchema =
	RevisionPublicationMetadataSchema.extend({
		id: z.string().describe("Current immutable revision id bound to the tedi."),
		targetRevisionId: z
			.string()
			.describe(
				"Older immutable revision whose content should be restored as a new head revision.",
			),
		tediId: z
			.string()
			.describe(
				"Single tedi whose fixed pin should move to the new rollback revision.",
			),
	});

export const ActivatePolicyPackRevisionInputSchema = z.strictObject({
	id: z.uuid(),
	organizationId: z.uuid(),
	tediId: z.uuid(),
	expectedRevisionId: z
		.uuid()
		.nullable()
		.describe(
			"Expected current policy pin for the audited compare-and-swap; null requires an unbound tedi. An already-applied target resumes reconciliation.",
		),
	changeReason: z.string().min(1).max(500),
});

export const ActivatePolicyPackRevisionOutputSchema = z.object({
	bindingApplied: z.literal(true),
	revisionId: z.uuid(),
	currentRevisionId: z
		.string()
		.nullable()
		.describe(
			"Policy pin observed after reconciliation; null means no pin was observed or readback failed. Check reconciled and error before treating activation as verified.",
		),
	configInvalidated: z.boolean(),
	reconciled: z.boolean(),
	cronSync: TediCronSyncResponseSchema.nullable().describe(
		"Runtime cron reconciliation receipt; null when the runtime call could not return a receipt. A durable binding may still have been applied.",
	),
	error: z
		.string()
		.nullable()
		.describe(
			"Sanitized reconciliation or readback failure after binding application; null only when the requested pin and runtime reconciliation were verified.",
		),
});
