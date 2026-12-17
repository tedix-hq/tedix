import * as z from "zod";
import { TediRunStatusSchema } from "./cognitive-runtime-enums";
import { HomeChildRunStatusSchema } from "./kernel-child-runs";
import { KernelRequestSnapshotSchema } from "./kernel-request";

export const ReadHomeRunInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
});
export type ReadHomeRunInput = z.infer<typeof ReadHomeRunInputSchema>;

export const HomeRunTraceBranchSchema = z.object({
	delegatedTediId: z.string(),
	childRunId: z.string(),
	workItemId: z.string().nullable(),
	status: HomeChildRunStatusSchema,
	observedRunIds: z.array(z.string()),
	eventIds: z.array(z.string()),
	auditEventIds: z.array(z.string()).default([]),
	toolEventIds: z.array(z.string()),
	workstationEventIds: z.array(z.string()),
	artifactIds: z.array(z.string()),
	finalMessageEventId: z.string().nullable(),
	terminalEventId: z.string().nullable(),
	latestEventAt: z.string().nullable(),
	evidenceAvailable: z.boolean(),
	truncated: z.boolean(),
});
export type HomeRunTraceBranch = z.infer<typeof HomeRunTraceBranchSchema>;

export const HomeRunTraceWakeReceiptSchema = z.object({
	id: z.string(),
	childRunId: z.string(),
	childStatus: z.string(),
	queuedAt: z.string(),
	ackedAt: z.string().nullable(),
	queueLatencyMs: z.number().int().nonnegative().nullable(),
});

export const HomeRunTraceSynthesisSchema = z.object({
	runId: z.string(),
	eventId: z.string(),
	childRunIds: z.array(z.string()),
	contentPreview: z.string().nullable(),
	createdAt: z.string(),
});

export const HomeRunTraceLatencySchema = z.object({
	/** Parent run wall time from durable creation to terminal completion. */
	parentElapsedMs: z.number().int().nonnegative().nullable(),
	/** Slowest acknowledged child-completion wake queue hop. */
	maxWakeQueueMs: z.number().int().nonnegative().nullable(),
	/** Final child wake notification to the canonical synthesis event. */
	finalWakeToSynthesisMs: z.number().int().nonnegative().nullable(),
});

export const HomeRunConvergenceHealthCodeSchema = z.enum([
	"terminal_child_without_wake",
	"acknowledged_wake_without_synthesis",
	"parent_completed_with_required_child_active",
	"child_evidence_missing",
	"child_evidence_truncated",
	"orphaned_workstation_reference",
	"repeated_synthesis_failures",
	"repeated_redrive_failures",
]);

export const HomeRunConvergenceHealthFindingSchema = z.object({
	code: HomeRunConvergenceHealthCodeSchema,
	severity: z.enum(["error", "warning"]),
	childRunId: z.string().nullable(),
	referenceId: z.string().nullable(),
	detail: z.string(),
});

export const HomeRunConvergenceHealthSchema = z.object({
	status: z.enum(["healthy", "degraded", "unhealthy"]),
	findings: z.array(HomeRunConvergenceHealthFindingSchema),
	counts: z.object({
		errors: z.number().int().nonnegative(),
		warnings: z.number().int().nonnegative(),
	}),
});
export type HomeRunConvergenceHealth = z.infer<
	typeof HomeRunConvergenceHealthSchema
>;

/**
 * Read-time convergence over canonical Kernel, tedi-runtime, artifact, and
 * wake ledgers. This is a reference graph, not a copied event store: ids point
 * back to their owning ledgers and callers use the existing evidence/event
 * reads for payload inspection.
 */
export const HomeRunTraceSchema = z.object({
	version: z.literal("home-run-trace.v1"),
	request: z
		.object({
			id: z.string(),
			version: z.number().int(),
			nextOwner: z.string(),
			nextAction: z.string(),
			nextDueAt: z.string().nullable(),
			snapshot: KernelRequestSnapshotSchema,
			events: z.array(
				z.object({
					id: z.string(),
					version: z.number().int(),
					createdAt: z.string(),
					snapshot: KernelRequestSnapshotSchema,
				}),
			),
		})
		.nullable()
		.optional(),
	organizationId: z.string(),
	conversationId: z.string(),
	homeRunId: z.string(),
	traceBundleId: z.string().nullable(),
	harnessVersionId: z.string().nullable(),
	status: TediRunStatusSchema,
	parentEventIds: z.array(z.string()),
	branches: z.array(HomeRunTraceBranchSchema),
	wakeReceipts: z.array(HomeRunTraceWakeReceiptSchema),
	synthesis: z.array(HomeRunTraceSynthesisSchema),
	latency: HomeRunTraceLatencySchema,
	eventIds: z.object({
		kernel: z.array(z.string()),
		tedi: z.array(z.string()),
		audit: z.array(z.string()).default([]),
	}),
	artifactIds: z.array(z.string()),
	health: HomeRunConvergenceHealthSchema,
	complete: z.boolean(),
	gaps: z.array(z.string()),
	assembledAt: z.string(),
	sources: z.array(
		z.enum([
			"harness_subject_trace_bundles",
			"kernel_runtime_events",
			"tedi_runtime_events",
			"tedi_artifacts",
			"kernel_wake_queue",
			"audit_events",
		]),
	),
});
export type HomeRunTrace = z.infer<typeof HomeRunTraceSchema>;

export const HOME_RUN_EVENTS_PAGE_MAX = 200;

export const ReadHomeRunEventsInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
	offset: z.number().int().nonnegative().optional(),
	tail: z.number().int().positive().optional(),
	// Bound one offset page. Defaults to the server page size; callers whose
	// transport caps the RESPONSE (the Code Mode gateway truncates a result over
	// its token limit, and a truncated page is indistinguishable from an empty
	// one) must page in slices small enough to survive that cap.
	limit: z
		.number()
		.int()
		.positive()
		.max(HOME_RUN_EVENTS_PAGE_MAX)
		.optional()
		.describe(
			"Optional for compatibility: existing readers (Tedix OS, the events SSE bridge) omit it and keep the full server page size. Absent means the server page size.",
		),
	waitMs: z.number().int().min(0).max(30000).optional(),
	// When set, scope the returned stream to a delegated child run's events
	// (events written with delegatedTediId + childRunId) instead of the parent
	// Home run's own events. delegatedTediId narrows further when a single
	// childRunId is reused across delegates.
	childRunId: z.string().min(1).optional(),
	delegatedTediId: z.string().min(1).optional(),
});
export type ReadHomeRunEventsInput = z.infer<
	typeof ReadHomeRunEventsInputSchema
>;
