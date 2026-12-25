import { z } from "zod";
import { ConfiguredLocalExecutorSchema } from "./local-executor";
import { ApprovalModeSchema } from "./workspace-agent-access";

export const WORK_DELEGATION_DEFAULTS = {
	approvalMode: "auto",
	maxDelegationDepth: 3,
	maxDescendants: 12,
	maxAttempts: 20,
} as const;

export const WorkDelegationSettingsSchema = z.strictObject({
	approvalMode: ApprovalModeSchema.optional(),
});

const key = z.string().trim().min(1).max(300);
const micros = z.number().int().safe().positive();

export const LaneExecutorSchema = z
	.object({
		id: key,
		kind: z.union([
			z.enum([
				"codex",
				"claude",
				"cursor",
				"antigravity",
				"opencode",
				"devin",
				"t3",
				"tedi",
				"skill",
			]),
			ConfiguredLocalExecutorSchema,
		]),
		principalType: z.enum(["external_agent", "tedi"]),
		principalId: key,
		resourceKey: key,
		/** Null means unavailable pricing, never a free execution. */
		costMicros: micros.nullable(),
		capabilities: z.array(key).max(100),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (
			value.kind !== "tedi" &&
			(value.kind !== "skill") !== (value.principalType === "external_agent")
		)
			ctx.addIssue({
				code: "custom",
				message: "Executor kind must match its admitted principal type",
			});
	});
export type LaneExecutor = z.infer<typeof LaneExecutorSchema>;

/** Owner-configured Work metadata; resource pools and envelopes are registered separately. */
export const LaneExecutionPolicySchema = z
	.object({
		version: z.literal(1),
		role: z.enum(["maker", "verification", "closure"]),
		sharedResourceKeys: z.array(key).min(1).max(10),
		/** Smaller than the shared pool, leaving reserved slots for verification/closure. */
		makerResourceKey: key,
		reservedSlots: z.number().int().min(1).max(1000),
		budgetEnvelopeIds: z.array(key).min(1).max(10),
		executors: z.array(LaneExecutorSchema).min(1).max(20),
		maxAttempts: z.number().int().min(1).max(20),
		maxDelegationDepth: z.number().int().min(0).max(10),
		maxDescendants: z.number().int().min(0).max(100).optional(),
		approvalMode: ApprovalModeSchema.optional(),
		/** Checked against parent links, starting at the first ancestor with a lane policy. */
		delegationDepth: z.number().int().min(0).max(10),
	})
	.strict()
	.superRefine((value, ctx) => {
		if (
			new Set(value.executors.map((e) => e.id)).size !==
				value.executors.length ||
			new Set(value.executors.map((e) => `${e.principalType}:${e.principalId}`))
				.size !== value.executors.length ||
			new Set(value.sharedResourceKeys).size !==
				value.sharedResourceKeys.length ||
			value.sharedResourceKeys.includes(value.makerResourceKey)
		)
			ctx.addIssue({
				code: "custom",
				message: "Lane resources and executors must be distinct",
			});
	});
export type LaneExecutionPolicy = z.infer<typeof LaneExecutionPolicySchema>;

/**
 * True when admission would refuse a route to this executor kind for pricing:
 * every lane executor of that kind has no cost. A priced executor of the same
 * kind keeps the route, since admission can still match that one.
 */
export function laneRouteUnpriced(
	policy: Pick<LaneExecutionPolicy, "executors">,
	executorKind: string,
) {
	const ofKind = policy.executors.filter((e) => e.kind === executorKind);
	return ofKind.length > 0 && ofKind.every((e) => e.costMicros === null);
}

export function laneResourceKeys(
	policy: LaneExecutionPolicy,
	executor: LaneExecutor,
) {
	return [
		...new Set([
			...policy.sharedResourceKeys,
			...(policy.role === "maker" ? [policy.makerResourceKey] : []),
			executor.resourceKey,
		]),
	];
}

export const LaneCheckpointSchema = z
	.object({
		previousAttemptId: key,
		executorId: key,
		/** A stable key is also used by admission and host delivery on replay. */
		key,
		status: z.enum(["reconcile", "ready", "dispatching", "continued", "held"]),
		writeReceiptRefs: z.array(key).max(100),
		uncertainWriteRefs: z.array(key).max(100),
		reconciledRefs: z.array(key).max(100),
		failedCostMicros: micros.nullable(),
		successorExecutorId: key.nullable(),
		successorAttemptId: key.nullable(),
		hostAcknowledgmentRef: key.nullable(),
		deadline: z.iso.datetime(),
		reason: key.nullable(),
	})
	.strict();
export type LaneCheckpoint = z.infer<typeof LaneCheckpointSchema>;

/**
 * An owner's grant of one extra Attempt: a replacement for a named failed one,
 * or one more run past the limit shared with parent and child Work.
 */
export const LaneAttemptGrantInputSchema = z
	.object({
		id: z.uuid(),
		attemptId: z
			.uuid()
			.optional()
			.describe(
				"The failed, rejected or expired Attempt to replace. Omit it to allow one more run when readiness reports runLimit, the reached run limit this Work shares with its parent and child Work.",
			),
		reason: z.string().trim().min(1).max(1000),
		expectedWorkItemVersion: z
			.number()
			.int()
			.positive()
			.optional()
			.describe(
				"For an owner, admin or authorized supervisor tedi acting on a displayed failure-limit hold, require that Work revision and that the hold still applies. Without attemptId it is the Work revision whose shared run limit was displayed.",
			),
	})
	.strict();
export const LaneAttemptGrantSchema = z
	.object({
		id: z.string(),
		workItemId: z.string(),
		attemptId: z.string().nullable(),
		reason: z.string(),
		occurredAt: z.string(),
	})
	.strict();
export type LaneAttemptGrant = z.infer<typeof LaneAttemptGrantSchema>;
