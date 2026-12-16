import * as z from "zod";

export const StewardCloseoutTargetsSchema = z
	.array(
		z.strictObject({
			id: z.uuid(),
			expectedWorkItemVersion: z.number().int().positive(),
			repositoryTargetId: z.string().trim().min(1).max(300),
		}),
	)
	.min(1)
	.max(8)
	.refine(
		(targets) =>
			new Set(targets.map((target) => target.id)).size === targets.length,
		"Closeout targets must be unique",
	);
export type StewardCloseoutTargets = z.infer<
	typeof StewardCloseoutTargetsSchema
>;

export const NativeStewardCloseoutProofSchema = z.strictObject({
	homeRunId: z.string().min(1).max(500),
	runId: z.string().min(1).max(500),
	linkedWorkItemId: z.uuid(),
	expectedWorkItemVersion: z.number().int().positive(),
});
export type NativeStewardCloseoutProof = z.infer<
	typeof NativeStewardCloseoutProofSchema
>;
export const NativeStewardCloseoutInputSchema = z.strictObject({
	id: z.literal("native-steward-closeout"),
	nativeStewardCloseout: NativeStewardCloseoutProofSchema.extend({
		id: z.uuid(),
	}).strict(),
});
export type NativeStewardCloseoutInput = z.infer<
	typeof NativeStewardCloseoutInputSchema
>;
