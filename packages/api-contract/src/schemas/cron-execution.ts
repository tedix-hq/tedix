import * as z from "zod";
import { JsonValueSchema } from "./common";

export const CronExecutionSchema = z.object({
	/** Cron name (e.g., 'brain-reflection', 'objective-review') */
	name: z.string(),
	/** Active execution mechanism after the cron-to-skill-workflow cutover. */
	mechanism: z.enum(["legacy_cron", "scheduled_skill_workflow"]).nullable(),
	/** Canonical run id for the latest execution, when one exists. */
	lastRunId: z.string().nullable(),
	/** Last execution time from the active durable execution ledger */
	lastExecutedAt: z.string().nullable(),
	/** Whether the last execution succeeded (null while running / never ran) */
	lastSuccess: z.boolean().nullable(),
	/** Number of executions in the last 24h */
	executionsLast24h: z.number(),
	/** Expected interval in hours */
	expectedIntervalHours: z.number(),
	/** Whether the cron is overdue */
	overdue: z.boolean(),
	/** Latest schedule/run state; budget governance is not projected as failure. */
	state: z.enum([
		"healthy",
		"disabled",
		"running",
		"failed",
		"overdue",
		"never_ran",
		"budget_blocked",
	]),
	budgetBlockedAt: z.string().nullable(),
	budgetBlockedReason: z.string().nullable(),
	budgetResetAt: z.string().nullable(),
	budgetBlockActive: z.boolean(),
	budgetAdmissionClass: z.enum(["background", "governed_learning"]).nullable(),
});

const CronExecutionStampBaseSchema = z.object({
	tediId: z.uuid(),
	/** Deterministic per-fire key from the runtime scheduler (`cron:{id}:{ts}`) */
	fireKey: z.string().min(1).max(256),
	/** Cron job name from the schedule payload (e.g. 'brain-reflection') */
	cronName: z.string().min(1).max(128),
	/** Runtime run id the fire dispatched */
	runId: z.string().max(256).optional(),
	/** ISO 8601 dispatch time */
	startedAt: z.string().min(1),
});

export const RecordCronExecutionInputSchema = z.discriminatedUnion("phase", [
	CronExecutionStampBaseSchema.extend({
		phase: z.literal("started"),
	}),
	CronExecutionStampBaseSchema.extend({
		phase: z.literal("finished"),
		status: z.enum(["success", "failure"]),
		/** ISO 8601 settle time */
		finishedAt: z.string().min(1),
		/** JSON summary of the state transitions the execution performed */
		transitions: z.record(z.string(), JsonValueSchema).optional(),
		/** Terminal error message for status=failure */
		error: z.string().max(4000).optional(),
	}),
]);
