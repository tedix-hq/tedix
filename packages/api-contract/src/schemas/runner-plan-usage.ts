import * as z from "zod";

export const RunnerPlanUsageSchema = z.object({
	source: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
	observedAt: z.number().int().positive(),
	label: z.string().trim().min(1).max(100).optional(),
	plan: z.string().trim().min(1).max(100).optional(),
	windows: z
		.array(
			z.object({
				name: z.string().trim().min(1).max(150),
				usedPercent: z.number().min(0).max(100).optional(),
				resetAt: z.number().int().positive().optional(),
				durationMinutes: z.number().int().positive().optional(),
			}),
		)
		.max(32),
	credits: z.object({ balance: z.number().nonnegative() }).optional(),
});
export type RunnerPlanUsage = z.infer<typeof RunnerPlanUsageSchema>;
