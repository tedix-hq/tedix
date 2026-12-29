const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
const maxSentenceLength = 120;
const maxCardLength = 180;

/** Keep catalog display copy independent of the store that supplied it. */
export function catalogDescription(
	source: string | null,
	{ brief = false } = {},
): string | null {
	const parts: string[] = [];
	for (const { segment } of sentences.segment(source ?? "")) {
		const text = segment.replace(/\s+/g, " ").trim();
		if (
			!text ||
			/\b(?:coming soon|stay tuned|will (?:soon|be available)|in the coming (?:weeks|months))\b/i.test(
				text,
			) ||
			/\b(?:only|exclusively|available) (?:directly )?(?:in|on|through|via|within) ChatGPT\b/i.test(
				text,
			)
		)
			continue;

		const neutral = text
			.replace(/\b(connects?) ChatGPT to\b/gi, "$1 to")
			.replace(
				/\b([Bb])ring(s?) (.+?) into ChatGPT(?=[.!?,;:…]|$)/g,
				(_, initial: string, ending: string, feature: string) =>
					`${initial === "B" ? "P" : "p"}rovide${ending} ${feature}`,
			)
			.replace(
				/ (?:directly )?(?:in|on|through|via|within) ChatGPT(?=[.!?,;:…]|$)/i,
				"",
			);
		// If a sentence still depends on ChatGPT, don't imply that it works here.
		if (/chatgpt/i.test(neutral)) continue;

		if (brief && neutral.length > maxSentenceLength) {
			if (parts.length) break;
			const prefix = neutral.slice(0, maxSentenceLength - 1);
			const lastSpace = prefix.lastIndexOf(" ");
			parts.push(`${lastSpace > 0 ? prefix.slice(0, lastSpace) : prefix}…`);
			break;
		}
		if (brief && parts.join(" ").length + 1 + neutral.length > maxCardLength)
			break;
		parts.push(neutral);
		if (brief && parts.length === 2) break;
	}
	return parts.length ? parts.join(" ") : null;
}
