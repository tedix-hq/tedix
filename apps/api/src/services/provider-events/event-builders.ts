import type { Subscription } from "./types";

export function reconciliationEvent(
	row: Subscription,
	deliveryId: string,
	// Provider input is already wrapped as untrusted data.
	event?: Record<string, unknown> | null,
) {
	return {
		kind: "skill_workflow" as const,
		organizationId: row.organizationId,
		tediId: row.tediId,
		skillId: row.skillId,
		expectedSkillRevision: row.skillRevision,
		idempotencyKey: `provider-event:${deliveryId}`,
		source: `provider:${row.adapter}`,
		params: {
			providerEvent: {
				subscriptionId: row.id,
				adapter: row.adapter,
				providerId: row.providerId,
				connectionInstanceId: row.connectionInstanceId,
				resourceKey: row.resourceKey,
				skillRevision: row.skillRevision,
				...(event ? { mcpAppId: row.mcpAppId, event } : {}),
			},
		},
	};
}

/**
 * A tedi turn in the conversation that set up the trigger. The event stays
 * wrapped as untrusted data; the tedi re-reads the source with its own tools.
 */
export function conversationWakeEvent(
	row: Subscription,
	deliveryId: string,
	event?: Record<string, unknown> | null,
) {
	const wrapped = event ?? {};
	return {
		kind: "tedi_turn" as const,
		organizationId: row.organizationId,
		tediId: row.tediId,
		conversationId: row.wakeConversationId!,
		idempotencyKey: `provider-event:${deliveryId}`,
		source: `provider:${row.adapter}`,
		content: [
			...(wrapped.checkIn === true
				? []
				: [
						`An event you asked to follow arrived: ${row.resourceKey} from ${row.providerId}.`,
						"Re-read what it refers to with your own tools, then tell the person in this conversation what happened and anything they need to do.",
					]),
			typeof wrapped.notice === "string" ? wrapped.notice : "",
			typeof wrapped.content === "string" ? wrapped.content : "",
		]
			.filter(Boolean)
			.join("\n\n"),
	};
}
