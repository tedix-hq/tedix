/** The agent (and its named producer) that put a card on the Deck. */
export function deckSourceKey(card: {
	creatorType: string;
	creatorId: string;
	metadata?: Record<string, unknown> | null;
}) {
	const source = card.metadata?.source;
	return `${card.creatorType}:${card.creatorId}${
		typeof source === "string" && source.trim()
			? `:${source.trim().slice(0, 80)}`
			: ""
	}`.slice(0, 300);
}

export function deckSourceLabel(sourceKey: string) {
	const [type, id, source] = sourceKey.split(":");
	const who = type === "tedi" ? "tedi" : type === "system" ? "Tedix" : "agent";
	return source ? `${source} (${who})` : `${who} ${String(id).slice(0, 8)}`;
}

/** Earned hiding is tracked per ask kind and source. */
export function deckHidingClassKey(askKind: string, sourceKey: string) {
	return `${askKind}|${sourceKey}`.slice(0, 300);
}
