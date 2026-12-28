/** A factory's own 0–1 priority for a card; undefined when it supplied none or an invalid one. */
export function factoryCardScore(card: {
	score?: unknown;
}): number | undefined {
	const { score } = card;
	return typeof score === "number" &&
		Number.isFinite(score) &&
		score >= 0 &&
		score <= 1
		? score
		: undefined;
}
