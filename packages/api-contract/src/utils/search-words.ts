/** The words a person typed into a search box, lowercase. */
export function searchWords(typed: string): string[] {
	return typed
		.normalize("NFC")
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
}

/** Every typed word occurs in the text, in any order. */
export function hasWords(text: string, typed: string): boolean {
	const lower = text.normalize("NFC").toLowerCase();
	return searchWords(typed).every((word) => lower.includes(word));
}

/** Bounded literal alternatives; never use the searcher's input as a pattern. */
export function searchRecovery(typed: string) {
	const phrase = searchWords(typed).join(" ");
	const swaps = new Set<string>();
	// Long queries and identifiers keep their ordinary literal behavior.
	if (phrase.length > 48) return { swaps: [], compound: "" };
	for (const word of phrase.matchAll(/\p{L}{4,}/gu)) {
		const letters = Array.from(word[0]);
		let offset = word.index;
		for (let index = 0; index < letters.length - 1; index++) {
			const left = letters[index]!;
			const right = letters[index + 1]!;
			if (left !== right)
				swaps.add(
					phrase.slice(0, offset) +
						right +
						left +
						phrase.slice(offset + left.length + right.length),
				);
			offset += left.length;
		}
	}
	const compact = phrase.replaceAll(" ", "");
	const compound =
		compact.length >= 8 && /^[\p{L}]+(?: [\p{L}]+)*$/u.test(phrase)
			? compact
			: "";
	return { swaps: [...swaps], compound };
}

export function searchRecoveryPattern(
	recovery: ReturnType<typeof searchRecovery>,
): string | undefined {
	const alternatives = recovery.swaps.map((swap) =>
		swap.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
	);
	if (recovery.compound)
		alternatives.push(Array.from(recovery.compound).join(" *"));
	return alternatives.length ? alternatives.join("|") : undefined;
}

/** A literal phrase first, then a single adjacent swap or a spacing variant. */
export function searchPhraseMatcher(typed: string) {
	const needle = searchWords(typed).join(" ");
	const pattern = searchRecoveryPattern(searchRecovery(typed));
	const recovery = pattern && new RegExp(pattern, "iu");
	return (text: string) => {
		const index = text.toLowerCase().indexOf(needle);
		if (index >= 0) return { index, length: needle.length, exact: true };
		const match = recovery ? recovery.exec(text) : null;
		return match
			? { index: match.index, length: match[0].length, exact: false }
			: undefined;
	};
}
