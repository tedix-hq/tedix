/**
 * What the workspace store sends when its agent lists where the sender's
 * chat could move. The store only names who is acting; the API reads the
 * sender's writable workspaces live on every call.
 */

import * as z from "zod";

export const WorkspaceChatDestinationsInputSchema = z.strictObject({
	organizationId: z.string().min(1),
	/** The workspace the chat is in now. */
	workspaceId: z.string().min(1),
	/** The signed-in person who sent the turn. */
	userId: z.string().min(1),
});

export type WorkspaceChatDestinationsInput = z.input<
	typeof WorkspaceChatDestinationsInputSchema
>;

export interface WorkspaceChatDestination {
	id: string;
	name: string;
	description: string | null;
	/** When the workspace last changed. */
	updatedAt: string;
	/** Said in plain words when the move makes a private chat visible to others. */
	visibilityNotice: string | null;
}

export type WorkspaceChatDestinationsResult =
	| { status: "destinations"; items: WorkspaceChatDestination[] }
	| { status: "refused"; message: string };
