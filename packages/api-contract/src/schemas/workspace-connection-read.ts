import { z } from "zod";
import { JsonValueSchema } from "./common";

export const WorkspaceConnectionActorSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("user"), id: z.string().min(1) }),
	z.strictObject({ kind: z.literal("tedi"), tediId: z.string().min(1) }),
	/** The workspace agent on a run nobody is present for, and who set it up. */
	z.strictObject({ kind: z.literal("schedule"), personId: z.string().min(1) }),
]);

export const WorkspaceConnectionReadInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	resourceId: z.string().min(1),
	/** Exact configured tool ID; ambiguous names are refused. */
	toolName: z.string().min(1),
	args: z.record(z.string(), JsonValueSchema),
	conversationId: z.string().min(1),
	actor: WorkspaceConnectionActorSchema,
	/** Omitted for the existing read-only callers. Writes always require review. */
	operation: z.enum(["read", "write"]).optional(),
	approvalRequestId: z.uuid().optional(),
	allowStanding: z.literal(true).optional(),
	/** No signed-in person sent this turn: a schedule or a tedi started it. The
	 * account may then be used only inside a standing permission. */
	unattended: z.literal(true).optional(),
	/** The person who sent the chat turn a tedi is answering. The call is theirs
	 * for a personal account, or a change no standing permission covers. */
	sender: z.string().min(1).optional(),
});

export const WorkspaceConnectionReadResultSchema = z.discriminatedUnion(
	"status",
	[
		z.strictObject({ status: z.literal("ok"), result: JsonValueSchema }),
		z.strictObject({
			status: z.literal("not_connected"),
			providerId: z.string().min(1),
			scope: z.enum(["user", "tenant"]),
			connectPath: z.string().min(1),
			reason: z.literal("expired").optional(),
			connectionInstanceId: z.string().min(1).optional(),
		}),
		z.strictObject({
			status: z.literal("approval_required"),
			approvalId: z.uuid(),
		}),
		z.strictObject({
			status: z.literal("refused"),
			message: z.string().min(1),
		}),
	],
);

export type WorkspaceConnectionActor = z.infer<
	typeof WorkspaceConnectionActorSchema
>;
export type WorkspaceConnectionReadInput = z.infer<
	typeof WorkspaceConnectionReadInputSchema
>;
export type WorkspaceConnectionReadResult = z.infer<
	typeof WorkspaceConnectionReadResultSchema
>;

export const WorkspaceConnectionDecisionInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	conversationId: z.string().min(1),
	approvalRequestId: z.uuid(),
	by: z.string().min(1),
	decision: z.enum(["approve", "deny"]),
});

export type WorkspaceConnectionDecisionInput = z.infer<
	typeof WorkspaceConnectionDecisionInputSchema
>;
export type WorkspaceConnectionDecisionResult =
	| { status: "approved" | "denied" }
	| { status: "refused"; message: string };

export const WorkspaceStandingDispatchSchema =
	WorkspaceConnectionReadInputSchema.pick({
		organizationId: true,
		workspaceId: true,
		resourceId: true,
		toolName: true,
		args: true,
		actor: true,
	}).extend({
		configHash: z.string().regex(/^[a-f0-9]{64}$/),
		accountHash: z.string().regex(/^[a-f0-9]{64}$/),
		expiresAt: z.number().int(),
		proof: z.string().regex(/^[a-f0-9]{64}$/),
	});
