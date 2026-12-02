import * as z from "zod";

/**
 * The Work dashboard app: one built-in view that each installed copy points at
 * a scope. Every copy runs the same code; only `scope` differs.
 */
export const WORK_DASHBOARD_ENTRY = "tedix:app/work-dashboard";

export const WorkDashboardScopeSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("organization") }),
	z.strictObject({ kind: z.literal("project"), projectId: z.uuid() }),
	z.strictObject({
		kind: z.literal("epic"),
		projectId: z.uuid(),
		epicId: z.uuid(),
	}),
	z.strictObject({ kind: z.literal("goal"), objectiveId: z.uuid() }),
]);
export type WorkDashboardScope = z.infer<typeof WorkDashboardScopeSchema>;

export const WorkDashboardConfigSchema = z.strictObject({
	version: z.literal(1),
	scope: WorkDashboardScopeSchema,
	/** Accepted work with no event for this long counts as stalled. */
	stalledAfterHours: z.number().int().min(1).max(168).default(12),
});
export type WorkDashboardConfig = z.infer<typeof WorkDashboardConfigSchema>;
