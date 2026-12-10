function splitTopLevel(selectList: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quoted = false;
	let current = "";
	for (let i = 0; i < selectList.length; i += 1) {
		const char = selectList[i];
		if (char === '"') quoted = !quoted;
		else if (!quoted && char === "(") depth += 1;
		else if (!quoted && char === ")") depth -= 1;
		if (char === "," && depth === 0 && !quoted) {
			parts.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current);
	return parts.map((part) => part.trim()).filter(Boolean);
}

/**
 * The output column names a statement will produce, in order.
 *
 * Returns an empty array for statements with no select list (inserts without
 * `returning`, updates, deletes), which callers should treat as "nothing to
 * check" rather than as a pass.
 */
export function outputColumnNames(sql: string): string[] {
	const lower = sql.toLowerCase();
	if (!lower.startsWith("select ")) return [];

	let depth = 0;
	let quoted = false;
	let fromIndex = -1;
	for (let i = 0; i < sql.length; i += 1) {
		const char = sql[i];
		if (char === '"') quoted = !quoted;
		else if (!quoted && char === "(") depth += 1;
		else if (!quoted && char === ")") depth -= 1;
		else if (!quoted && depth === 0 && lower.startsWith("from ", i)) {
			// Guard against a bare `from` inside an identifier boundary.
			if (i > 0 && /\s/.test(sql[i - 1] ?? "")) {
				fromIndex = i;
				break;
			}
		}
	}
	const selectList = sql.slice(
		"select ".length,
		fromIndex === -1 ? undefined : fromIndex,
	);

	return splitTopLevel(selectList).map((item) => {
		const aliased = item.match(/\s+as\s+"([^"]+)"$/i);
		if (aliased?.[1]) return aliased[1];
		const trailingIdentifier = item.match(/"([^"]+)"\s*$/);
		if (trailingIdentifier?.[1]) return trailingIdentifier[1];
		return item;
	});
}

/** D1 collapses duplicate column names before Drizzle can decode fields by position. */
export function duplicateOutputColumns(sql: string): string[] {
	const seen = new Set<string>();
	const duplicates = new Set<string>();
	for (const name of outputColumnNames(sql)) {
		if (seen.has(name)) duplicates.add(name);
		seen.add(name);
	}
	return [...duplicates];
}
