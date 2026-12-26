/** The words a person typed into a search box, lowercase. */
export function searchWords(typed: string): string[] {
	return typed.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

/** Every typed word occurs in the text, in any order. */
export function hasWords(text: string, typed: string): boolean {
	const lower = text.toLowerCase();
	return searchWords(typed).every((word) => lower.includes(word));
}
