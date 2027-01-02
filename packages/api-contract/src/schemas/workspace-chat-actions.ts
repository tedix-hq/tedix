import * as z from "zod";
import type { GuestBrowserView } from "./tedi-guest-turn";
import { WorkspaceChatStateChangeSchema } from "./workspace-chat-state";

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
			/** The page size that fills the watching person's panel. It is applied
			 * only while a tedi has the browser; a person in control sizes it. */
			fit: z
				.object({
					width: z.int().min(200).max(4_000),
					height: z.int().min(100).max(4_000),
				})
				.optional(),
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
		/** Scrolls a page the person watches but does not control. */
		z.object({
			type: z.literal("scroll"),
			revision: browserRevision,
			deltaY: z.int().min(-10_000).max(10_000),
		}),
		/** Which site the open page's sign-in could be kept for. */
		z.object({ type: z.literal("sign_in"), revision: browserRevision }),
		z.object({
			type: z.literal("keep"),
			revision: browserRevision,
			/** The site the person confirmed; another open page is refused. */
			site: z.string().min(1).max(253),
			allowTedi: z.boolean(),
		}),
		/**
		 * In a chat other people can open: let the tedi use the kept sign-in
		 * this browser holds from this chat for a while, or stop that.
		 */
		z.object({
			type: z.literal("chat_use"),
			revision: browserRevision,
			site: z.string().min(1).max(253),
			allow: z.boolean(),
		}),
	]),
});

export type WorkspaceCloudBrowserAction = z.infer<
	typeof WorkspaceCloudBrowserActionSchema
>;
/** Server-to-server only. The chat HTTP schema never accepts this command. */
export type WorkspaceCloudBrowserCommand =
	| WorkspaceCloudBrowserAction["command"]
	| {
			type: "approved_preview";
			approvalId: string;
			url: string;
			expiresAt: number;
	  };

export type WorkspaceCloudBrowserStatus =
	| { state: "closed" }
	| { state: "busy" }
	| { state: "error"; message: string }
	| {
			state: "person" | "tedi";
			revision: string;
			presentationRevision?: string;
			privatePreview?: true;
			approvalId?: string;
			view?: GuestBrowserView;
			/** This browser holds a kept sign-in, so no tedi may control it. */
			signedInSite?: string;
			/** The answer to `sign_in`. */
			signIn?: { site: string; saved: boolean; tediAllowed: boolean };
			/**
			 * Set in a chat other people can open. `signInAllowed` says whether the
			 * tedi may use this browser's kept sign-in from this chat now.
			 */
			sharedChat?: { signInAllowed: boolean };
	  };

export const WorkspaceChatActionSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("rename"),
		conversationId,
		title: z.string().trim().min(1).max(200),
	}),
	/** A new name from the organization's background model. */
	z.object({ type: z.literal("regenerate_title"), conversationId }),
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
	/** The signed-in person's own snooze, settle and unread state. */
	z.object({
		type: z.literal("state"),
		conversationId,
		change: WorkspaceChatStateChangeSchema,
	}),
]);

export type WorkspaceChatAction = z.infer<typeof WorkspaceChatActionSchema>;
