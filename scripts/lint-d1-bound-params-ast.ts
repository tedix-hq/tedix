/** Source-text helpers for the bound-params lint: paren/argument scanning and chunk/array-literal detection. */

export interface BoundParamsFinding {
	file: string;
	line: number;
	argument: string;
}

/** Index of the paren closing the one at `openIndex`, string-aware. */
export function matchParen(source: string, openIndex: number): number {
	let depth = 0;
	let quote: string | null = null;
	for (let index = openIndex; index < source.length; index += 1) {
		const char = source[index] as string;
		const previous = index > 0 ? source[index - 1] : "";
		if (quote) {
			if (char === quote && previous !== "\\") quote = null;
		} else if (char === '"' || char === "'" || char === "`") {
			quote = char;
		} else if ("([{".includes(char)) {
			depth += 1;
		} else if (")]}".includes(char)) {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return -1;
}

/** Split on commas that sit at nesting depth zero and outside strings. */
export function splitArgsTopLevel(source: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let current = "";
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index] as string;
		const previous = index > 0 ? source[index - 1] : "";
		if (quote) {
			if (char === quote && previous !== "\\") quote = null;
		} else if (char === '"' || char === "'" || char === "`") {
			quote = char;
		} else if ("([{".includes(char)) {
			depth += 1;
		} else if (")]}".includes(char)) {
			depth -= 1;
		} else if (char === "," && depth === 0) {
			parts.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current);
	return parts;
}

/**
 * Identifiers in `text` that hold chunked values: loop/callback bindings over
 * a `chunkForBoundParams()` result, directly or through an intermediate
 * chunk-list variable.
 */
export function collectChunkIdentifiers(text: string): Set<string> {
	// Variables holding the chunk LIST (an array of chunks). `chunk()` is the
	// equivalent work-items helper (packages/db/src/queries/work-items/guards.ts).
	const chunkLists = new Set(
		[
			...text.matchAll(
				/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:chunkForBoundParams|chunk)\s*\(/g,
			),
		].map((match) => match[1] as string),
	);

	const chunks = new Set<string>();

	// for (const chunk of chunkForBoundParams(...)) — with or without an
	// intermediate chunk-list variable.
	for (const match of text.matchAll(
		/for\s*\(\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s+of\s+((?:chunkForBoundParams|chunk)\s*\(|[A-Za-z_$][\w$]*)/g,
	)) {
		const binding = match[1] as string;
		const source = (match[2] as string).trim();
		if (/^(?:chunkForBoundParams|chunk)\s*\($/.test(source)) {
			chunks.add(binding);
		} else if (chunkLists.has(source)) {
			chunks.add(binding);
		}
	}

	// The hand-rolled window idiom: `const batch = ids.slice(i, i + SIZE)`.
	// Window arithmetic (`+`/`*` in the end index) marks a genuine chunk; a
	// bare `.slice(0, cap)` does not qualify.
	for (const match of text.matchAll(
		/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[A-Za-z_$][\w$.]*\.slice\s*\(([^()]*)\)/g,
	)) {
		if (isSliceWindow(match[2] as string)) chunks.add(match[1] as string);
	}

	// chunkForBoundParams(...).map((chunk) => ...) / .flatMap((chunk) => ...)
	for (const match of text.matchAll(/chunkForBoundParams\s*(\()/g)) {
		const open = match.index + match[0].length - 1;
		const close = matchParen(text, open);
		if (close === -1) continue;
		const tail = text.slice(close + 1);
		const callback = tail.match(
			/^\s*\.(?:map|flatMap)\s*\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*[),]/,
		);
		if (callback) chunks.add(callback[1] as string);
	}

	// chunkListVar.map((chunk) => ...) / .flatMap((chunk) => ...)
	for (const listName of chunkLists) {
		for (const match of text.matchAll(
			new RegExp(
				`\\b${listName}\\s*\\.(?:map|flatMap)\\s*\\(\\s*\\(?\\s*([A-Za-z_$][\\w$]*)\\s*[),]`,
				"g",
			),
		)) {
			chunks.add(match[1] as string);
		}
	}

	return chunks;
}

/**
 * True when a `.slice(start, end)` argument list is window arithmetic
 * (`i, i + SIZE`) rather than a bare cap (`0, 200`). A bare cap silently
 * drops everything past it and can still exceed the parameter budget once
 * other bound params join the statement.
 */
export function isSliceWindow(argsSource: string): boolean {
	const args = splitArgsTopLevel(argsSource);
	if (args.length !== 2) return false;
	return /[+*]/.test(args[1] as string);
}

/**
 * `const X = [...]` array-literal bindings, module- or function-scoped —
 * bounded by construction. An EMPTY literal is excluded: `const rows = []` is
 * the accumulator idiom and says nothing about its final size.
 */
export function collectConstArrayLiterals(text: string): Set<string> {
	return new Set(
		[
			...text.matchAll(
				/^\s*(?:export\s+)?const\s+([A-Za-z_$][\w$]*)(?:\s*:[^=\n]+)?\s*=\s*(?:Object\.freeze\s*\(\s*)?\[\s*(?!\])/gm,
			),
		].map((match) => match[1] as string),
	);
}
