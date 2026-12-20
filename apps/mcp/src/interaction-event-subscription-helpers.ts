import type { InteractionEventCredential } from "./interaction-event-auth";
import { INTERACTION_REPLY_EVENT } from "./interaction-event-definition";

type InteractionTarget = Pick<
	InteractionEventCredential,
	"organizationId" | "requestId"
>;

export function matchesInteractionTarget(
	target: InteractionTarget,
	expected: InteractionTarget,
): boolean {
	return (
		target.organizationId === expected.organizationId &&
		target.requestId === expected.requestId
	);
}

export function matchesReplySubscription(
	subscription: InteractionTarget & { expiresAt: number },
	event: InteractionTarget,
	now: number,
): boolean {
	return (
		subscription.expiresAt > now &&
		matchesInteractionTarget(subscription, event)
	);
}

export async function subscriptionId(
	credential: Pick<
		InteractionEventCredential,
		"mcpUrl" | "organizationId" | "requestId"
	>,
	owner: string,
	url: string,
): Promise<string> {
	const { mcpUrl, organizationId, requestId } = credential;
	const hash = await digest(
		JSON.stringify([
			owner,
			mcpUrl,
			organizationId,
			requestId,
			url,
			INTERACTION_REPLY_EVENT,
		]),
	);
	return `sub_${organizationId}_${requestId}_${hash}`;
}

async function digest(value: string): Promise<string> {
	return Array.from(
		new Uint8Array(
			await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
		),
		(b) => b.toString(16).padStart(2, "0"),
	).join("");
}
