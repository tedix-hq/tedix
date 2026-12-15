import * as z from "zod";
import { MachineNameSchema } from "./machines";

export const RUNNER_HOUR_MS = 3_600_000;
export const RUNNER_AWAKE_SLOT_MS = 10_000;
export const RUNNER_AWAKE_MASK_LENGTH =
	RUNNER_HOUR_MS / RUNNER_AWAKE_SLOT_MS / 4;
export const EMPTY_RUNNER_AWAKE_MASK = "0".repeat(RUNNER_AWAKE_MASK_LENGTH);

export const RunnerEventSchema = z.enum([
	"admitted",
	"settled",
	"completed",
	"run-failed",
	"skipped",
	"deferred",
]);
export const RunnerOutcomeSchema = z.enum([
	"waiting_on_user",
	"succeeded",
	"landed_unverified",
	"failed",
	"rejected",
	"cancelled",
	"expired",
	"deferred",
	"other",
]);
export const RunnerWorkTypeSchema = z.enum([
	"new",
	"check",
	"fix",
	"follow_up",
]);
export const RunnerHoldReasonSchema = z.enum([
	"authentication",
	"capacity",
	"coordinator",
	"dependencies",
	"gateway_limit",
	"live_attempt",
	"machine_resources",
	"repository",
	"routing",
	"scheduled",
	"waiting_on_person",
	"other",
]);
const count = z.number().int().nonnegative();
const routeKey = z
	.string()
	.regex(/^(?:mechanical|general|hard|unknown)\/[\w.-]{1,80}$/);
const counters = {
	events: z.partialRecord(RunnerEventSchema, count),
	outcomes: z.partialRecord(RunnerOutcomeSchema, count),
	workTypes: z.partialRecord(RunnerWorkTypeSchema, count),
	skipReasons: z.partialRecord(RunnerHoldReasonSchema, count),
	deferralReasons: z.partialRecord(RunnerHoldReasonSchema, count),
	routes: z.record(routeKey, count),
};
const hour = z.number().int().nonnegative().multipleOf(RUNNER_HOUR_MS);
export const RunnerWindowEventSchema = z.enum([
	"routed",
	"admitted",
	"settled",
	"run-failed",
]);
export const RUNNER_MINUTE_MS = 60_000;
export const MAX_RUNNER_WINDOW_MINUTES = 1440;
const reasonKey = z.string().regex(/^[\w .:/-]{1,80}$/);
const MinuteCountsSchema = z.strictObject({
	events: z.partialRecord(RunnerWindowEventSchema, count),
	reasons: z
		.record(reasonKey, count)
		.refine((value) => Object.keys(value).length <= 9),
	worktreeLockWaitMs: count.optional(),
	sourceLockWaitMs: count.optional(),
});
export const RunnerThroughputSnapshotSchema = z.strictObject({
	hour,
	revision: z.number().int().positive(),
	awakeMask: z
		.string()
		.length(RUNNER_AWAKE_MASK_LENGTH)
		.regex(/^[0-9a-f]+$/),
	...counters,
	routes: counters.routes.refine((value) => Object.keys(value).length <= 32),
	minutes: z
		.record(z.string().regex(/^(?:[0-9]|[1-5][0-9])$/), MinuteCountsSchema)
		.optional(),
});
export type RunnerThroughputSnapshot = z.infer<
	typeof RunnerThroughputSnapshotSchema
>;
export const ReportRunnerThroughputInputSchema = z.strictObject({
	machineName: MachineNameSchema,
	sourceId: z.uuid(),
	hours: z
		.array(RunnerThroughputSnapshotSchema)
		.min(1)
		.max(8)
		.refine(
			(hours) => new Set(hours.map(({ hour }) => hour)).size === hours.length,
		),
});
export const ListRunnerThroughputInputSchema = z.strictObject({
	machineName: MachineNameSchema.describe(
		"Machine name as shown in dispatcher health",
	),
	hours: z.number().int().min(1).max(48).default(12),
	windowMinutes: z
		.number()
		.int()
		.min(1)
		.max(MAX_RUNNER_WINDOW_MINUTES)
		.optional()
		.describe(
			"Also report the last N minutes (for example 15 or 30): routed, admitted, settled and run-failed counts, the most common failure and limit reasons, and the longest worktree and source lock waits at checkout. Counted by whole minute from the machine's runners.",
		),
});
export const RoutePicksReportSchema = z
	.strictObject({
		decisions: count,
		firstInMenu: count,
		byMenuPosition: z.record(z.string(), count),
		routes: z.array(
			z.strictObject({
				route: z.string(),
				picks: count,
				share: z.number().min(0).max(1),
				meanMenuPosition: z.number().min(1),
				firstInMenu: count,
			}),
		),
	})
	.describe(
		"Clef's picks over the same hours, organization-wide: how often it chose the route listed first in the runner's menu (position 1) against later ones, and each route's share. Shadow and repeated requests are not counted.",
	);
export type RoutePicksReport = z.infer<typeof RoutePicksReportSchema>;
export const RunnerWindowReportSchema = z.strictObject({
	minutes: z.number().int().positive(),
	since: z.iso.datetime(),
	until: z.iso.datetime(),
	events: z.strictObject({
		routed: count,
		admitted: count,
		settled: count,
		"run-failed": count,
	}),
	topReasons: z.array(z.strictObject({ reason: z.string(), count })),
	maxWorktreeLockWaitSeconds: z.number().nonnegative(),
	maxSourceLockWaitSeconds: z.number().nonnegative(),
});
export const ListRunnerThroughputResultSchema = z.strictObject({
	machineName: MachineNameSchema,
	routePicks: RoutePicksReportSchema,
	window: RunnerWindowReportSchema.optional(),
	hours: z.array(
		z.strictObject({
			hourStartedAt: z.iso.datetime(),
			awakeSeconds: count.max(3600),
			...counters,
		}),
	),
});
