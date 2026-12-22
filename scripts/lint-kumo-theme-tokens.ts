export type ThemeColorTokens = {
	/** Token names from `--color-<name>` in `@theme` (valid on every color utility prefix). */
	readonly color: ReadonlySet<string>;
	/** Token names from `--text-color-<name>` in `@theme` (valid on `text-*` only). */
	readonly textColor: ReadonlySet<string>;
	/** Token names from `--text-<name>` in `@theme` (font-size utilities valid on `text-*` only). */
	readonly textSize: ReadonlySet<string>;
};

function extractThemeBlocks(css: string): string[] {
	const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
	const blocks: string[] = [];
	const headerRe = /@theme(?:\s+inline)?\s*\{/g;
	for (let m = headerRe.exec(stripped); m; m = headerRe.exec(stripped)) {
		let depth = 1;
		let i = m.index + m[0].length;
		const start = i;
		while (i < stripped.length && depth > 0) {
			if (stripped[i] === "{") depth++;
			else if (stripped[i] === "}") depth--;
			i++;
		}
		blocks.push(stripped.slice(start, i - 1));
		headerRe.lastIndex = i;
	}
	return blocks;
}

export function extractThemeTokens(
	cssSources: readonly string[],
): ThemeColorTokens {
	const color = new Set<string>();
	const textColor = new Set<string>();
	const textSize = new Set<string>();

	for (const css of cssSources) {
		for (const block of extractThemeBlocks(css)) {
			for (const m of block.matchAll(
				/(?:^|[\s;])--(color|text-color|text)-((?:kumo|tedix)-[a-z0-9-]+)\s*:/g,
			)) {
				const [, namespace, token] = m;
				if (!token || token.includes("--")) continue;
				if (namespace === "color") color.add(token);
				else if (namespace === "text-color") textColor.add(token);
				else if (namespace === "text") textSize.add(token);
			}
		}
	}

	return { color, textColor, textSize };
}

export function isValidSemanticToken(
	prefix: string,
	token: string,
	validTokens: ThemeColorTokens,
): boolean {
	if (validTokens.color.has(token)) return true;
	if (prefix === "text") {
		return validTokens.textColor.has(token) || validTokens.textSize.has(token);
	}
	return false;
}
