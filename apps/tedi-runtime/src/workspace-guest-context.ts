import { significantWords } from "@tedix/context-core/text-utils";

/** 9,500 characters total, with a separate 2,700 for approved workspace lessons. */
export const WORKSPACE_GUEST_CONTEXT_CHARS = {
	digest: 1_500,
	facts: 2_500,
	coreMemory: 2_500,
	skills: 1_500,
	taskState: 1_500,
} as const;

export function relevantContextLines(
	lines: readonly string[],
	query: string,
	maxChars: number,
): string[] {
	const words = (value: string) => new Set(significantWords(value));
	const terms = words(query);
	const ranked = lines
		.map((line) => ({
			line,
			score: [...words(line)].filter((word) => terms.has(word)).length,
		}))
		.sort((a, b) => b.score - a.score);
	const selected: string[] = [];
	for (const { line, score } of ranked) {
		if (!score) break;
		if (line.length + 1 > maxChars) continue;
		selected.push(line);
		maxChars -= line.length + 1;
	}
	return selected;
}
