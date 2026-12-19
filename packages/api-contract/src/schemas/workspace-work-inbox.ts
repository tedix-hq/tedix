import * as z from "zod";
import { ListWorkInteractionInboxInputSchema } from "./work-interaction-queries";
import { RespondToWorkInteractionInputSchema } from "./work-interactions";

export const WorkspaceWorkInboxPageSchema =
	ListWorkInteractionInboxInputSchema.pick({ cursor: true }).extend({
		limit: z.number().int().min(1).max(20).default(10),
	});

export const WorkspaceWorkAnswerSchema = z.strictObject({
	requestId: RespondToWorkInteractionInputSchema.shape.requestId,
	expectedRequestVersion:
		RespondToWorkInteractionInputSchema.shape.expectedRequestVersion,
	body: z.string().trim().min(1).max(1_000),
});

const workspaceSender = {
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	senderSubject: z.string().min(1),
};

export const WorkspaceWorkInboxInputSchema = z.discriminatedUnion("action", [
	z.strictObject({
		...workspaceSender,
		action: z.literal("list"),
		page: WorkspaceWorkInboxPageSchema,
	}),
	z.strictObject({
		...workspaceSender,
		action: z.literal("answer"),
		answer: WorkspaceWorkAnswerSchema,
	}),
]);

export type WorkspaceWorkInboxInput = z.input<
	typeof WorkspaceWorkInboxInputSchema
>;
