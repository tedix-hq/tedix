/**
 * Ids of the people named with an @ in the text: "@Ada Lovelace" or "@Ada".
 * `people` maps an id to a name. At most ten are returned. The chat composer
 * and Work comments share this rule so a mention means the same everywhere.
 */
export function mentionedIds(
	text: string,
	people: Iterable<readonly [id: string, name: string]>,
): string[] {
	const lower = text.toLowerCase();
	if (!lower.includes("@")) return [];
	const found = new Set<string>();
	for (const [id, name] of people) {
		const full = name.trim().toLowerCase();
		const first = full.split(/\s+/)[0] ?? "";
		const named = [full, first].some(
			(candidate) =>
				candidate.length >= 2 &&
				new RegExp(
					`@${candidate.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}])`,
					"u",
				).test(lower),
		);
		if (named) found.add(id);
		if (found.size >= 10) break;
	}
	return [...found];
}
