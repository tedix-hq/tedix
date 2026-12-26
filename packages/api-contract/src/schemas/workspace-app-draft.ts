import { z } from "zod";

export const PublishAppDraftSchema = z.strictObject({
	appId: z.string().uuid(),
	proposalId: z.string().uuid(),
	expectedSequence: z.number().int().nonnegative(),
	rationale: z.string().trim().min(1).max(2000),
});
export type PublishAppDraft = z.infer<typeof PublishAppDraftSchema>;

/** Only the workspace store supplies the sender and source, never sandbox code. */
export const WorkspacePublishAppDraftSchema = PublishAppDraftSchema.extend({
	organizationId: z.string().min(1),
	workspaceId: z.string().uuid(),
	conversationId: z.string().uuid(),
	turnId: z.string().uuid(),
	userId: z.string().min(1),
});
export type WorkspacePublishAppDraft = z.infer<
	typeof WorkspacePublishAppDraftSchema
>;

/** This conversation's own draft, discarded at the person's request. */
export const DiscardAppDraftSchema = PublishAppDraftSchema.omit({
	rationale: true,
});
export type DiscardAppDraft = z.infer<typeof DiscardAppDraftSchema>;

export const WorkspaceDiscardAppDraftSchema =
	WorkspacePublishAppDraftSchema.omit({ rationale: true });
export type WorkspaceDiscardAppDraft = z.infer<
	typeof WorkspaceDiscardAppDraftSchema
>;

/** Ends every refusal that leaves a draft waiting on its chat card; nothing failed. */
export const APP_DRAFT_WAITS_FOR_CARD =
	"It is not published; it waits for Accept and publish on its chat card.";

/** What publishDraft returns when the draft waits for a person instead. */
export interface AppDraftWaiting {
	published: false;
	reason: string;
}

export interface StagedAppDraft {
	appId: string;
	name: string;
	proposalId: string;
	sequence: number;
	baseRevisionId: string;
	files: string[];
	/** What the change does, in the agent's words, once it asked to publish. */
	summary?: string;
}
