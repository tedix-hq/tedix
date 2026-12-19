/** String values longer than this are folded in the default JSON view. */
const FOLDED_STRING_LENGTH = 120;

/**
 * Pretty-print a value for the JSON view. With `fold`, string values longer
 * than `FOLDED_STRING_LENGTH` are shortened and report how much was hidden,
 * so one huge field does not bury the rest.
 */
export function formatJson(
	value: unknown,
	options: { fold?: boolean } = {},
): { text: string; folded: number } {
	let folded = 0;
	const text = JSON.stringify(
		value,
		options.fold
			? (_key, item: unknown) => {
					if (typeof item === "string" && item.length > FOLDED_STRING_LENGTH) {
						folded += 1;
						const hidden = item.length - FOLDED_STRING_LENGTH;
						return `${item.slice(0, FOLDED_STRING_LENGTH)}… (${hidden} more characters)`;
					}
					return item;
				}
			: undefined,
		2,
	);
	return { text: text ?? String(value), folded };
}

/**
 * Indent JSON text that may be cut short and so cannot be parsed. Strings are
 * copied as they are; only structure outside strings is re-indented.
 */
export function formatPartialJson(raw: string): string {
	let out = "";
	let depth = 0;
	let inString = false;
	const newline = () => `\n${"  ".repeat(depth)}`;
	for (let index = 0; index < raw.length; index += 1) {
		const char = raw[index]!;
		if (inString) {
			out += char;
			if (char === "\\" && index + 1 < raw.length) {
				out += raw[index + 1];
				index += 1;
			} else if (char === '"') inString = false;
			continue;
		}
		if (/\s/.test(char)) continue;
		if (char === '"') {
			inString = true;
			out += char;
		} else if (char === "{" || char === "[") {
			depth += 1;
			out += char + newline();
		} else if (char === "}" || char === "]") {
			depth = Math.max(0, depth - 1);
			out += newline() + char;
		} else if (char === ",") {
			out += char + newline();
		} else if (char === ":") {
			out += ": ";
		} else {
			out += char;
		}
	}
	return out.replace(/\{\n\s*\}/g, "{}").replace(/\[\n\s*\]/g, "[]");
}

/** "3 fields", "12 items" — the size hint on a collapsed JSON view. */
export function jsonSizeLabel(value: unknown): string | null {
	if (Array.isArray(value)) {
		return `${value.length} item${value.length === 1 ? "" : "s"}`;
	}
	if (value && typeof value === "object") {
		const count = Object.keys(value).length;
		return `${count} field${count === 1 ? "" : "s"}`;
	}
	return null;
}
