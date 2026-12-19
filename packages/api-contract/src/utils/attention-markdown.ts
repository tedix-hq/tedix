import type { AttentionDisplayCard } from "../schemas/attention";

function askPrefix(card: AttentionDisplayCard) {
	const tags = [
		card.askLabel,
		card.overdue ? "Overdue" : null,
		card.handled ? "Handled" : null,
		card.expired ? "Expired" : null,
		card.draftedNotSent ? "Drafted, not sent" : null,
	].filter(Boolean);
	const due =
		card.dueAt && card.askLabel
			? ` · due ${card.dueAt.replace("T", " ").slice(0, 16)}`
			: "";
	return tags.length ? `[${tags.join(" · ")}${due}] ` : "";
}

export function attentionMarkdown(
	cards: AttentionDisplayCard[],
	complete: boolean,
): string {
	const lines = cards.map((card) =>
		[
			`- ${askPrefix(card)}${card.ask.replace(/[\[\]\r\n]/g, " ")}`,
			card.context && `  ${card.context}`,
			card.whyMe && `  Why you: ${card.whyMe}`,
			card.ifYes && `  If yes: ${card.ifYes}`,
			card.why && `  ${card.why}`,
			card.confidence != null && `  ${Math.round(card.confidence * 100)}% sure`,
			card.options.length > 0 &&
				`  Choices: ${card.options.map((option) => `${option.label}${option.recommended ? " (recommended)" : ""}${option.consequence ? `: ${option.consequence}` : ""}`).join(" / ")}`,
			!card.options.length &&
				card.actions.length > 0 &&
				`  Choices: ${card.actions.map((action) => action.label).join(" / ")}`,
			`  Details: [Original request](${card.source})`,
		]
			.filter(Boolean)
			.join("\n"),
	);
	const stale = cards.filter((card) => card.draftedNotSent).length;
	return [
		...(complete
			? []
			: ["Some sources could not be read. Reload before deciding."]),
		...(stale
			? [
					`Drafted, not sent: ${stale} message draft${stale === 1 ? "" : "s"} waiting to be sent.`,
				]
			: []),
		...lines,
		...(cards.length
			? []
			: [
					complete
						? "Nothing needs your attention right now."
						: "No cards loaded; the inventory is incomplete.",
				]),
	].join("\n");
}
