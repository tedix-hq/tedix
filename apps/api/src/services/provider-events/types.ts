import {
	FOLLOW_UNTIL_ARGUMENT,
	FollowUntilSchema,
} from "@tedix/api-contract/schemas/provider-events";
import type { ProviderEventSubscriptionRow } from "@tedix/db/schema/provider-events";
import { z } from "zod";
export type Subscription = ProviderEventSubscriptionRow;
export const CONVERSATION_TRIGGER_WINDOW_MS = 60 * 60_000;
export type Registration = {
	providerChannelId: string;
	resourceId: string | null;
	expiresAt: string;
	mcpProtocolVersion?: string;
};
export type ProviderAdapter = {
	validateResource: (
		token: string,
		subscription: Subscription,
	) => Promise<void>;
	register: (
		token: string,
		subscription: Subscription,
		channelId: string,
		secret: string,
		callback: string,
	) => Promise<Registration>;
	stop: (
		token: string,
		providerChannelId: string,
		resourceId: string | null,
	) => Promise<void>;
};
export type ProviderFetch = typeof fetch;
export async function callbackTokenHash(token: string) {
	const bytes = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(token),
	);
	return [...new Uint8Array(bytes)]
		.map((x) => x.toString(16).padStart(2, "0"))
		.join("");
}
export function constantEqual(a: string, b: string) {
	let mismatch = a.length ^ b.length;
	for (let i = 0; i < Math.max(a.length, b.length); i++)
		mismatch |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
	return mismatch === 0;
}
export async function requireProviderResponse(response: Response) {
	if (!response.ok)
		throw new Error(`Provider request failed (${response.status})`);
	return response;
}

export const slackHistoryFailure = z.object({
	ok: z.literal(false),
	error: z.enum([
		"not_in_channel",
		"channel_not_found",
		"missing_scope",
		"token_revoked",
	]),
});

export class SlackHistoryError extends Error {
	constructor(code: z.infer<typeof slackHistoryFailure>["error"]) {
		super(`Provider request failed (slack:${code})`);
		this.name = "SlackHistoryError";
	}
}

export function mcpEventSettings(row: Pick<Subscription, "eventArguments">) {
	const { [FOLLOW_UNTIL_ARGUMENT]: stored, ...args } = row.eventArguments ?? {};
	return { args, followUntil: FollowUntilSchema.safeParse(stored).data };
}

const EVENT_ARGUMENTS_READBACK_MAX_CHARS = 4000;
/** Stored mcp_events filter for readbacks; omitted with a flag when oversized. */
export function eventArgumentsReadback(
	row: Pick<Subscription, "adapter" | "eventArguments">,
) {
	if (row.adapter !== "mcp_events" || !row.eventArguments) return {};
	const { args, followUntil } = mcpEventSettings(row);
	return {
		...(JSON.stringify(args).length <= EVENT_ARGUMENTS_READBACK_MAX_CHARS
			? { eventArguments: args }
			: { eventArgumentsTruncated: true }),
		...(followUntil ? { followUntil } : {}),
	};
}
