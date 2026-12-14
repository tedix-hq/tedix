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
export const RunnerThroughputSnapshotSchema = z.strictObject({
	hour,
	revision: z.number().int().positive(),
	awakeMask: z
		.string()
		.length(RUNNER_AWAKE_MASK_LENGTH)
		.regex(/^[0-9a-f]+$/),
	...counters,
	routes: counters.routes.refine((value) => Object.keys(value).length <= 32),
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
export const ListRunnerThroughputResultSchema = z.strictObject({
	machineName: MachineNameSchema,
	routePicks: RoutePicksReportSchema,
	hours: z.array(
		z.strictObject({
			hourStartedAt: z.iso.datetime(),
			awakeSeconds: count.max(3600),
			...counters,
		}),
	),
});
