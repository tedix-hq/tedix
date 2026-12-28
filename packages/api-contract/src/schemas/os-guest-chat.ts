/**
 * A guest link for one workspace chat. The link lives in `os_share_links`
 * (resource type `chat`), and the one browser that opens it gets the only
 * `os_share_sessions` row the link can have.
 */

import * as z from "zod";

export const GUEST_CHAT_TTL_MS = 24 * 60 * 60 * 1000;
export const GUEST_CHAT_MESSAGE_MAX = 4_000;
export const GUEST_CHAT_PENDING_MAX = 5;

/** The share record's resource id: the chat's workspace and the chat. */
export function guestChatResourceId(
	workspaceId: string,
	conversationId: string,
): string {
	return `${workspaceId}:${conversationId}`;
}

export function parseGuestChatResourceId(resourceId: string) {
	const at = resourceId.indexOf(":");
	return at > 0
		? {
				workspaceId: resourceId.slice(0, at),
				conversationId: resourceId.slice(at + 1),
			}
		: null;
}

/** Why a chat cannot be shared with a guest. */
export const GuestChatRefusalSchema = z.enum([
	"personal_account",
	"archived",
	"gone",
	"no_access",
]);
export type GuestChatRefusal = z.infer<typeof GuestChatRefusalSchema>;

export const GuestChatMessageSchema = z.object({
	id: z.string(),
	role: z.enum(["user", "assistant", "step"]),
	text: z.string(),
});
export type GuestChatMessage = z.infer<typeof GuestChatMessageSchema>;

export const GuestChatViewSchema = z.object({
	title: z.string(),
	messages: z.array(GuestChatMessageSchema),
	/** A reply is being written. */
	working: z.boolean(),
	/** What this guest sent that the owner has not decided yet. */
	pending: z.array(z.object({ id: z.string(), text: z.string() })),
	expiresAt: z.string(),
});
export type GuestChatView = z.infer<typeof GuestChatViewSchema>;

export const GuestChatRequestSchema = z.object({
	id: z.string().uuid(),
	text: z.string(),
	at: z.string(),
});
export type GuestChatRequest = z.infer<typeof GuestChatRequestSchema>;

const chatAddress = z.strictObject({
	workspaceId: z.string().uuid(),
	conversationId: z.string().min(1).max(200),
});
export const GuestChatAddressSchema = chatAddress;

export const GuestChatStateSchema = z.object({
	/** False when the organization turned guest links off. */
	enabled: z.boolean(),
	refusal: GuestChatRefusalSchema.nullable(),
	share: z
		.object({
			expiresAt: z.string(),
			/** A browser opened the link. */
			opened: z.boolean(),
			/** This person made the link and decides what the guest sends. */
			mine: z.boolean(),
		})
		.nullable(),
	requests: z.array(GuestChatRequestSchema),
});
export type GuestChatState = z.infer<typeof GuestChatStateSchema>;

export const GuestChatDecideSchema = chatAddress.extend({
	requestId: z.string().uuid(),
	decision: z.enum(["send", "dismiss"]),
});
