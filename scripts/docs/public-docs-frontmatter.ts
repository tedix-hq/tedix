export function frontmatter(text: string, path: string): string {
	if (!text.startsWith("---\n")) {
		throw new Error(`${path}: missing YAML frontmatter`);
	}
	const end = text.indexOf("\n---\n", 4);
	if (end === -1) throw new Error(`${path}: unterminated YAML frontmatter`);
	return text.slice(4, end);
}

export function requireField(meta: string, field: string, path: string): void {
	if (!new RegExp(`^${field}:\\s*.+$`, "m").test(meta)) {
		throw new Error(`${path}: missing ${field} frontmatter`);
	}
}

export function requireListField(
	meta: string,
	field: string,
	path: string,
): void {
	const match = new RegExp(
		`^${field}:\\s*\\n((?:[ \\t]+-[ \\t]+\\S.*(?:\\n|$))+)`,
		"m",
	).exec(meta);
	if (!match?.[1]) throw new Error(`${path}: missing non-empty ${field} list`);
}

export function fieldValue(meta: string, field: string): string | null {
	const value = new RegExp(`^${field}:\\s*(.+)$`, "m").exec(meta)?.[1]?.trim();
	return value?.replace(/^['"]|['"]$/g, "") ?? null;
}
