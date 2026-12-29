import { isRecord } from "@tedix/api-contract/utils/is-record";

const MAX_CHARS = 4_000;
const TEXT_KEYS = new Set(["text", "input", "title", "notes"]);

/** Every paragraph, cell and text box, as a person would read it. */
function texts(value: unknown, found: string[] = []): string[] {
	if (Array.isArray(value)) for (const item of value) texts(item, found);
	else if (isRecord(value)) {
		const { content } = value;
		if (
			Array.isArray(content) &&
			content.some((part) => isRecord(part) && typeof part.text === "string")
		)
			found.push(
				content
					.map((part) => (isRecord(part) ? (part.text ?? "") : ""))
					.join(""),
			);
		else
			for (const [key, part] of Object.entries(value))
				if (typeof part !== "string") texts(part, found);
				else if (TEXT_KEYS.has(key)) found.push(part);
	}
	return found;
}

/**
 * The paragraphs, cells and text boxes a person changed since the saved copy.
 * If the file goes out of reach before they are saved, they are shown to copy.
 */
export function unsavedWords(saved: unknown, shown: unknown): string {
	const known = new Map<string, number>();
	for (const text of texts(saved)) known.set(text, (known.get(text) ?? 0) + 1);
	return texts(shown)
		.filter((text) => {
			const left = known.get(text) ?? 0;
			if (left) known.set(text, left - 1);
			return !left && text.trim() !== "";
		})
		.join("\n")
		.slice(0, MAX_CHARS);
}
