import * as z from "zod";

export const WorkItemReviewPolicySchema = z.enum([
	"none",
	"check",
	// Older name for "check": accepted, then stored and handled as "check".
	"review",
	"approval",
]);
export type WorkItemReviewPolicy = z.infer<typeof WorkItemReviewPolicySchema>;

/** What a delegated task waited for when its answer reached the chat. */
export const PendingWorkReviewSchema = z.object({
	kind: z.enum(["check", "approval"]),
	workItemId: z.string().min(1),
});
export type PendingWorkReview = z.infer<typeof PendingWorkReviewSchema>;

export const WorkVerificationMethodSchema = z.enum([
	"none",
	"self",
	"check",
	"review",
	"approval",
]);
export type WorkVerificationMethod = z.infer<
	typeof WorkVerificationMethodSchema
>;

export const WorkVerificationOutcomesInputSchema = z
	.object({
		since: z.iso.datetime(),
		until: z.iso.datetime(),
		projectId: z.uuid().optional(),
	})
	.refine(({ since, until }) => {
		const duration = Date.parse(until) - Date.parse(since);
		return duration > 0 && duration <= 90 * 86_400_000;
	}, "Choose a completion window of up to 90 days");

export const WorkVerificationOutcomesResultSchema = z.object({
	observedAt: z.iso.datetime(),
	rows: z.array(
		z.object({
			projectId: z.string().nullable(),
			reviewPolicy: WorkItemReviewPolicySchema,
			verificationMethod: WorkVerificationMethodSchema.or(
				z.literal("unrecorded"),
			),
			completed: z.number().int().nonnegative(),
			reopened: z.number().int().nonnegative(),
			fixes: z.number().int().nonnegative(),
			incidents: z.number().int().nonnegative(),
			observedChecks: z.number().int().nonnegative(),
			observedChecksWithIncident: z.number().int().nonnegative(),
			wouldBlock: z.number().int().nonnegative(),
			wouldBlockWithIncident: z.number().int().nonnegative(),
			itemsWaitingOnPerson: z.number().int().nonnegative(),
			personWaitSeconds: z.number().int().nonnegative(),
		}),
	),
});

export const WorkItemVerificationInputSchema = z.object({ id: z.uuid() });

export const WorkItemCheckVerdictSchema = z.enum([
	"pass",
	"fail",
	"cannot_judge",
]);

export const WorkItemVerificationResultSchema = z.object({
	workItemId: z.uuid(),
	observedAt: z.iso.datetime(),
	delivery: WorkVerificationOutcomesResultSchema.shape.rows.element
		.pick({
			reviewPolicy: true,
			verificationMethod: true,
			fixes: true,
			incidents: true,
			observedChecks: true,
			personWaitSeconds: true,
		})
		.extend({
			completedAt: z.string(),
			checkVerdict: WorkItemCheckVerdictSchema.nullable(),
			reopened: z.boolean(),
		})
		.nullable(),
});
