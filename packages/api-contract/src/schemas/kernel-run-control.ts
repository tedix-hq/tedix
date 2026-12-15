import * as z from "zod";
import { ApprovalEditsInputSchema } from "./approval-edits";

export const CancelHomeRunInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
	reason: z.string().max(2000).optional(),
});
export type CancelHomeRunInput = z.infer<typeof CancelHomeRunInputSchema>;

export const SteerHomeRunInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
	instruction: z.string().min(1).max(4000),
	idempotencyKey: z.string().min(1).max(200).optional(),
});
export type SteerHomeRunInput = z.infer<typeof SteerHomeRunInputSchema>;

export const RunSteeringMessageSchema = z.object({
	id: z.string(),
	content: z.string(),
	status: z.enum(["queued", "read", "withdrawn", "failed"]),
});
export type RunSteeringMessage = z.infer<typeof RunSteeringMessageSchema>;

export const ControlRunSteeringInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
	action: z.enum(["inspect", "withdraw"]),
});

export const RuntimeRunSteeringInputSchema = z.discriminatedUnion("action", [
	z.object({
		action: z.literal("enqueue"),
		runId: z.string().min(1),
		sessionKey: z.string().min(1),
		id: z.string().min(1).max(1000),
		content: z.string().trim().min(1).max(4000),
		/**
		 * True when a signed-in person sent this follow-up from their own chat.
		 * The API sets it from the authenticated session and never from request
		 * input. Absent counts as not a person.
		 */
		sentByPerson: z.boolean().optional(),
	}),
	z.object({
		action: z.literal("inspect"),
		runId: z.string().min(1),
		sessionKey: z.string().min(1),
	}),
	z.object({
		action: z.literal("withdraw"),
		runId: z.string().min(1),
		sessionKey: z.string().min(1),
	}),
]);
export type RuntimeRunSteeringInput = z.infer<
	typeof RuntimeRunSteeringInputSchema
>;

export const RetryHomeRunInputSchema = z.object({
	organizationId: z.string().optional(),
	runId: z.string().min(1),
});
export type RetryHomeRunInput = z.infer<typeof RetryHomeRunInputSchema>;

export const RespondHomeApprovalInputSchema = z.union([
	z
		.object({
			organizationId: z.string().optional(),
			runId: z.string().min(1),
			resumeOnly: z.literal(true),
			approvalEventId: z.string().min(1).max(2000),
			approvalEventSet: z
				.object({
					eventIds: z.array(z.string().min(1).max(2000)).min(2).max(8),
					digest: z
						.string()
						.regex(/^[a-f0-9]{64}$/)
						.describe(
							"SHA-256 of sorted-key canonical JSON {originalExpiresAt, events}, where events are the complete ordered approval.resolved rows from JSON-serialized readRunEvents. Full producer snapshots are separately validated and fenced by the server.",
						),
				})
				.strict()
				.optional(),
			expectedWorkItemVersion: z.number().int().positive(),
		})
		.strict(),
	z.object({
		organizationId: z.string().optional(),
		runId: z.string().min(1),
		/**
		 * Required decision — respond_home_approval is THE Home approval surface.
		 * The target is resolved FROM THE RUN: a parked `home_tool_write` approval
		 * card, a Home delegation recommendation, a workstation attachment work
		 * order, or a proposed Home plan.
		 */
		resumeOnly: z.literal(false).optional(),
		decision: z.enum(["approve", "reject"]),
		delegateRecommendation: z.boolean().optional(),
		edits: ApprovalEditsInputSchema.optional(),
		/** Plan target only: optional subset of plan assignment ids. */
		assignmentIds: z.array(z.string().min(1)).optional(),
		note: z.string().max(2000).optional(),
		/**
		 * Held hand-off target only, with `decision: "approve"`: also record a
		 * standing allow for the same target tedi in this conversation, so later
		 * turns that would hold for the same soft reason start on their own. The
		 * row is read by the kernel; it never clears a policy deny, a
		 * human-reserved action or a capability gap.
		 */
		rememberForSession: z.boolean().optional(),
	}),
]);
export type RespondHomeApprovalInput = z.infer<
	typeof RespondHomeApprovalInputSchema
>;
