import * as z from "zod";
import { LocalExecutorSchema } from "./local-executor";
import { MachineNameSchema } from "./machines";
import { OfficeObservationSchema } from "./office-activity";

/** Local coding-agent hosts that report turn status through the Tedix plugin. */
export const WorkAgentSessionHarnessSchema = z.union([
	LocalExecutorSchema,
	z.literal("skill"),
]);

/** State reported by a plugin hook at a turn boundary. */
export const WorkAgentSessionStateSchema = z.enum([
	"needs_you",
	"error",
	"done",
	"working",
	"ended",
]);

/** `idle` is derived from heartbeat age; `ended` requires an explicit report. */
export const WorkAgentSessionEffectiveStateSchema = z.enum([
	"needs_you",
	"error",
	"done",
	"working",
	"idle",
	"ended",
]);

const LaneUsageSchema = z.strictObject({
	input: z.number().int().nonnegative(),
	cached: z.number().int().nonnegative(),
	output: z.number().int().nonnegative(),
	reasoning: z.number().int().nonnegative(),
});

/** The last measurement sent while an Attempt still held its lease. */
export const WorkAttemptRunnerSampleSchema = z.strictObject({
	modelId: z.string().max(200).nullable(),
	usage: LaneUsageSchema.nullable(),
	wallTimeMs: z.number().int().nonnegative(),
});
export type WorkAttemptRunnerSample = z.infer<
	typeof WorkAttemptRunnerSampleSchema
>;

export const HeartbeatWorkAttemptInputSchema = z.object({
	id: z.uuid(),
	attemptId: z.uuid(),
	runnerSample: WorkAttemptRunnerSampleSchema.optional(),
	costMicros: z
		.number()
		.int()
		.nonnegative()
		.optional()
		.describe(
			"Spend committed so far by this Attempt, in micros; replaces the running total on its budget reservation.",
		),
});

const SummarySchema = z
	.string()
	.trim()
	.max(200)
	.describe("One plain-text line describing the session's latest outcome.");

export const MAX_SUBSCRIPTION_WINDOW_MINUTES = 31 * 24 * 60;

export const RunnerSubscriptionUsageSchema = z
	.strictObject({
		window: z.string().min(1).max(200),
		windowMinutes: z
			.number()
			.int()
			.positive()
			.max(MAX_SUBSCRIPTION_WINDOW_MINUTES),
		monthlyPriceUsd: z.number().positive().max(100_000),
		resetAt: z.number().int().positive(),
		before: z.number().min(0).max(100),
		after: z.number().min(0).max(100),
		beforeAt: z.number().int().positive(),
		afterAt: z.number().int().positive(),
	})
	.refine(
		(value) =>
			value.before <= value.after &&
			value.resetAt - value.windowMinutes * 60_000 <= value.beforeAt &&
			value.beforeAt < value.afterAt &&
			value.afterAt < value.resetAt,
	);

// A structured reply can contain escaped JSON. Each decoded character can
// occupy up to six characters on the wire, including in review findings.
export const MAX_LANE_FINAL_MESSAGE = 512 * 1024;

/** Observed execution facts, separate from Work admission and verification. */
export const LaneTelemetryInputSchema = z
	.strictObject({
		executor: WorkAgentSessionHarnessSchema,
		model: z.string().max(200).nullable(),
		provider: z.string().max(80).nullable(),
		reasoningEffort: z.string().max(40).nullable(),
		brief: z.string().max(24000),
		startedAt: z.iso.datetime(),
		finishedAt: z.iso.datetime().nullable(),
		heartbeatAt: z.iso.datetime(),
		outcome: z.enum(["succeeded", "stopped", "failed"]).nullable(),
		finalMessage: z.string().max(MAX_LANE_FINAL_MESSAGE),
		tools: z
			.record(z.string().max(200), z.number().int().nonnegative())
			.refine((v) => Object.keys(v).length <= 200),
		usage: LaneUsageSchema.nullable(),
		usageSamples: z
			.array(
				z.strictObject({
					model: z.string().max(200),
					granularity: z.enum(["request", "aggregate"]).optional(),
					input: z.number().int().nonnegative(),
					cached: z.number().int().nonnegative(),
					output: z.number().int().nonnegative(),
					reasoning: z.number().int().nonnegative(),
					cacheWrite: z.number().int().nonnegative().default(0),
					cacheWrite1h: z.number().int().nonnegative().optional(),
					cacheWrite5m: z.number().int().nonnegative().optional(),
					webSearchRequests: z.number().int().nonnegative().optional(),
					webFetchRequests: z.number().int().nonnegative().optional(),
					serviceTier: z.string().max(80).optional(),
					inferenceGeo: z.string().max(80).optional(),
					modelContextWindow: z.number().int().positive().optional(),
				}),
			)
			.max(10000)
			.optional(),
		shas: z.array(z.string().regex(/^[a-f0-9]{40}$/)).max(100),
		workItems: z.array(z.uuid()).max(100),
		corrections: z.array(z.string().max(2000)).max(20),
		source: z.enum(["wrapper", "hook", "import", "runtime"]),
		rateScope: z.string().max(200).optional(),
	})
	.refine((v) => !v.finishedAt || v.finishedAt >= v.startedAt, {
		message: "Finish precedes start",
	})
	.refine(
		(v) =>
			!v.usage ||
			(v.usage.cached <= v.usage.input && v.usage.reasoning <= v.usage.output),
		{ message: "Token subsets exceed totals" },
	);

export const ReconcileRunnerUsageInputSchema = z.strictObject({
	workItemId: z.uuid(),
	attemptId: z.uuid(),
	externalSessionKey: z.string().min(1).max(500),
	/** Empty when the agent host confirms the agent never started a turn. */
	usageSamples: LaneTelemetryInputSchema.shape.usageSamples.unwrap(),
});

export const LaneTelemetrySchema = z.object({
	...LaneTelemetryInputSchema.shape,
	// Stored Work briefs can exceed the host-report input limit.
	brief: z.string(),
	estimatedCostUsd: z.number().nonnegative().nullable(),
	rateVersionId: z.string().nullable(),
	rateVersionIds: z.array(z.string()).optional(),
	estimatedAt: z.iso.datetime().optional(),
	lesson: z.string().nullable(),
	lessonStatus: z.enum(["pending", "extracted", "unavailable"]),
});

export const ReportWorkAgentSessionStatusInputSchema = z.strictObject({
	observation: OfficeObservationSchema.optional(),
	replacesSessionKey: z
		.string()
		.regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/)
		.optional()
		.describe(
			"Previous host status key replaced by this claimed lane session; only the caller's same-harness row is retired.",
		),
	telemetry: LaneTelemetryInputSchema.optional(),
	harness: WorkAgentSessionHarnessSchema,
	sessionKey: z
		.string()
		.regex(/^[A-Za-z0-9][A-Za-z0-9:_-]{0,127}$/)
		.describe(
			"The claimed external session key, otherwise the host's own session id.",
		),
	state: WorkAgentSessionStateSchema,
	summary: SummarySchema,
	label: z
		.string()
		.trim()
		.max(120)
		.describe(
			"Short human label: lane/session name or prompt heading; empty uses the linked Work title.",
		),
	projectId: z
		.uuid()
		.optional()
		.describe(
			"Work project the session's checkout is bound to; ignored unless it belongs to the caller's organization.",
		),
	machineName: MachineNameSchema.optional().describe(
		"Computer a person started this session on, by the name its runners report; omitted for sessions a Tedix lane started.",
	),
	workItemId: z
		.uuid()
		.optional()
		.describe(
			"Work Item the session has selected; ignored unless it belongs to the caller's organization.",
		),
});

export const CopyCompletedAgentSessionEventsInputSchema = z.strictObject({
	userId: z.string().min(1),
	harness: WorkAgentSessionHarnessSchema,
	sessionKey: ReportWorkAgentSessionStatusInputSchema.shape.sessionKey,
	before: z.iso.datetime({ precision: 3 }),
	afterSequence: z.int().nonnegative().optional(),
});

export const CopyCompletedAgentSessionEventsResultSchema = z.strictObject({
	verifiedRows: z.int().nonnegative(),
	nextAfterSequence: z.int().positive().nullable(),
});

export const WorkAgentSessionStatusSchema = z.strictObject({
	id: z.uuid(),
	telemetry: LaneTelemetrySchema.nullable().optional(),
	brief: z
		.string()
		.optional()
		.describe("The lane brief or latest requesting chat, when recorded."),
	harness: WorkAgentSessionHarnessSchema,
	sessionKey: z.string(),
	label: z.string(),
	state: WorkAgentSessionEffectiveStateSchema,
	effectiveState: WorkAgentSessionEffectiveStateSchema,
	summary: z.string(),
	projectId: z
		.string()
		.nullable()
		.describe("Null when the session is not bound to a Work project."),
	workItemId: z
		.string()
		.nullable()
		.describe("Null when the session has no selected Work Item."),
	workItemTitle: z.string().nullable().optional(),
	machineName: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Computer a person started this session on; null for Tedix lanes and for reports that named no computer.",
		),
	stateSince: z.iso.datetime(),
	lastEventAt: z.iso.datetime(),
});

export const ReportWorkAgentSessionStatusResultSchema = z.strictObject({
	session: WorkAgentSessionStatusSchema,
	changed: z
		.boolean()
		.describe("True when the reported state differs from the stored one."),
});

export const ListWorkAgentSessionsInputSchema = z.strictObject({
	includeEnded: z.boolean().optional(),
	discovered: z
		.boolean()
		.optional()
		.describe(
			"True selects sessions the caller started on a computer outside Tedix lanes. False excludes those sessions. Omit to list both.",
		),
});

export const ListWorkAgentSessionsResultSchema = z.strictObject({
	sessions: z
		.array(WorkAgentSessionStatusSchema)
		.describe(
			"The caller's own sessions, most urgent first: needs_you, error, done, working, idle, ended.",
		),
	counts: z.record(WorkAgentSessionEffectiveStateSchema, z.number().int()),
});

/** Contributor state: a board state, or `unknown` when only Attempts are known. */
export const WorkProjectContributorStateSchema = z.enum([
	...WorkAgentSessionEffectiveStateSchema.options,
	"unknown",
]);

export const ListWorkProjectContributorsInputSchema = z.strictObject({
	projectId: z.uuid(),
});

export const WorkProjectContributorSchema = z.strictObject({
	sessionKey: z
		.string()
		.describe("`<harness>:<host session id>`, as Work Attempts store it."),
	harness: z.string(),
	name: z
		.string()
		.describe(
			"Session name or folder and branch; the session key when unreported.",
		),
	state: WorkProjectContributorStateSchema,
	summary: z.string(),
	lastActivityAt: z.iso.datetime(),
	workItemId: z
		.string()
		.nullable()
		.describe("Null when no current or recent Work Item is known."),
	workItemTitle: z
		.string()
		.nullable()
		.describe("Null when no current or recent Work Item is known."),
	attempts: z
		.number()
		.int()
		.describe("Attempts this session held on the project's Work Items."),
});

export const ListWorkProjectContributorsResultSchema = z.strictObject({
	contributors: z
		.array(WorkProjectContributorSchema)
		.describe(
			"Every Claude Code and Codex session that reported into the project or held an Attempt on its Work Items, active first, then by last activity.",
		),
});
