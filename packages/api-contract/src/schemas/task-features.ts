/**
 * Task features Clef reads from a Work Item's text: its difficulty, the area
 * of the product it changes, and its size. Routing matches historical
 * outcomes on these values; a field Clef cannot read is null.
 */

import * as z from "zod";

export const TASK_DIFFICULTIES = ["mechanical", "general", "hard"] as const;
export const TASK_AREAS = [
	"tedix-os",
	"api",
	"database",
	"tedi-runtime",
	"mcp-gateway",
	"cli-plugins",
	"work-runners",
	"other",
] as const;
export const TASK_SIZES = ["small", "medium", "large"] as const;

export const TaskFeaturesSchema = z.object({
	difficulty: z
		.enum(TASK_DIFFICULTIES)
		.nullable()
		.describe("How much judgment and coordination the Work needs"),
	area: z
		.enum(TASK_AREAS)
		.nullable()
		.describe("The product area the Work changes"),
	size: z
		.enum(TASK_SIZES)
		.nullable()
		.describe("How much change the Work needs"),
});
export type TaskFeatures = z.infer<typeof TaskFeaturesSchema>;

/**
 * Which results a route was scored on: matched on the task's features, or
 * every result for this kind of Work when the features were missing or too
 * few results matched.
 */
export const TaskFeatureEvidenceSchema = z.enum([
	"features",
	"all-outcomes",
	"no-features",
]);
export type TaskFeatureEvidence = z.infer<typeof TaskFeatureEvidenceSchema>;
