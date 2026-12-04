import { z } from "zod";

export interface ConversationWorkLink {
	organizationId: string;
	workspaceId: string;
	conversationId: string;
	workItemId: string;
}

export interface ConversationWorkCard {
	workItemId: string;
	title: string;
	disposition: string;
	attempt: { id: string; state: string; outcome: string | null } | null;
	landed: boolean;
	check: string | null;
	waiting: { prompt: string | null } | null;
}

export const TrackWorkDraftSchema = z.object({
	title: z.string().trim().min(1).max(240),
	brief: z.string().trim().min(1).max(8_000),
	doneWhen: z.string().trim().min(1).max(2_000),
	projectId: z.uuid().optional(),
});

export type TrackWorkDraft = z.infer<typeof TrackWorkDraftSchema>;
