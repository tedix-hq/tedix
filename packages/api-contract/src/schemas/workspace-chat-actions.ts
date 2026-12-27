import * as z from "zod";
import type { GuestBrowserView } from "./tedi-guest-turn";

const conversationId = z.string().regex(/^[A-Za-z0-9_-]{1,48}$/);

const browserRevision = z.uuid();
export const WorkspaceCloudBrowserActionSchema = z.object({
	type: z.literal("cloud_browser"),
	conversationId,
	command: z.discriminatedUnion("type", [
		z.object({
			type: z.literal("status"),
			connect: z.boolean().optional(),
			viewRevision: browserRevision.optional(),
		}),
		z.object({
			type: z.literal("open"),
			url: z
				.url({ protocol: /^https?$/ })
				.max(2_000)
				.refine((value) => {
					const url = new URL(value);
					return !url.username && !url.password;
				}),
		}),
		z.object({ type: z.literal("give"), revision: browserRevision }),
		z.object({ type: z.literal("take"), revision: browserRevision }),
		z.object({ type: z.literal("close"), revision: browserRevision }),
	]),
});

export type WorkspaceCloudBrowserAction = z.infer<
	typeof WorkspaceCloudBrowserActionSchema
>;
export type WorkspaceCloudBrowserStatus =
	| { state: "closed" }
	| { state: "busy" }
	| { state: "error"; message: string }
	| {
			state: "person" | "tedi";
			revision: string;
			approvalId?: string;
			view?: GuestBrowserView;
	  };

export const WorkspaceChatActionSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("rename"),
		conversationId,
		title: z.string().trim().min(1).max(200),
	}),
	z.object({
		type: z.literal("pin"),
		conversationId,
		pinned: z.boolean(),
	}),
	z.object({
		type: z.literal("archive"),
		conversationId,
		archived: z.boolean(),
	}),
	z.object({ type: z.literal("delete"), conversationId }),
]);

export type WorkspaceChatAction = z.infer<typeof WorkspaceChatActionSchema>;
