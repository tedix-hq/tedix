/**
 * The text of an MCP content array (`[{"type":"text","text":"…"}]`), or null
 * when `value` is not one. Non-text items are not rendered here, so an array
 * holding anything but text items is left alone.
 */
export function unwrapMcpContent(value: unknown): string | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	const texts: string[] = [];
	for (const item of value) {
		if (
			!item ||
			typeof item !== "object" ||
			(item as { type?: unknown }).type !== "text" ||
			typeof (item as { text?: unknown }).text !== "string"
		) {
			return null;
		}
		texts.push((item as { text: string }).text);
	}
	const text = texts.join("\n\n").trim();
	return text || null;
}
