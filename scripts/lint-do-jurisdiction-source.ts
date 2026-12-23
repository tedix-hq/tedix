const TEST_FILE_RE = /(?:^|[/\\])(?:test|tests|fixtures|__tests__)[/\\]/i;
const DECLARATION_RE = /\.(?:test|spec)\.ts$|\.d\.ts$/;

export function isScanned(path: string): boolean {
	if (!path.endsWith(".ts") && !path.endsWith(".tsx")) return false;
	if (DECLARATION_RE.test(path)) return false;
	if (TEST_FILE_RE.test(path)) return false;
	return true;
}

/**
 * Blank out comments and the CONTENTS of string/template literals, preserving
 * offsets and newlines, so detection fires only on executable syntax — not on
 * doc comments describing addressing or on generated code carried as data.
 */
export function maskSource(source: string, blankStrings: boolean): string {
	const out = source.split("");
	const blank = (from: number, to: number): void => {
		for (let i = from; i < to && i < out.length; i++) {
			if (out[i] !== "\n") out[i] = " ";
		}
	};
	type Frame =
		| { readonly kind: "template" }
		| { kind: "code"; readonly interpolation: boolean; depth: number };
	const stack: Frame[] = [{ kind: "code", interpolation: false, depth: 0 }];

	let i = 0;
	while (i < source.length) {
		const top = stack[stack.length - 1];
		const char = source[i];
		const next = source[i + 1];

		if (top?.kind === "template") {
			if (char === "\\") {
				if (blankStrings) blank(i, i + 2);
				i += 2;
				continue;
			}
			if (char === "`") {
				stack.pop();
				i += 1;
				continue;
			}
			if (char === "$" && next === "{") {
				stack.push({ kind: "code", interpolation: true, depth: 0 });
				i += 2;
				continue;
			}
			if (blankStrings) blank(i, i + 1);
			i += 1;
			continue;
		}
		if (!top || top.kind !== "code") break;

		if (char === "/" && next === "/") {
			let end = source.indexOf("\n", i);
			if (end === -1) end = source.length;
			blank(i, end);
			i = end;
			continue;
		}
		if (char === "/" && next === "*") {
			const close = source.indexOf("*/", i + 2);
			const end = close === -1 ? source.length : close + 2;
			blank(i, end);
			i = end;
			continue;
		}
		if (char === '"' || char === "'") {
			let j = i + 1;
			while (j < source.length) {
				if (source[j] === "\\") {
					j += 2;
					continue;
				}
				if (source[j] === char || source[j] === "\n") break;
				j += 1;
			}
			if (blankStrings) blank(i + 1, j);
			i = j + 1;
			continue;
		}
		if (char === "`") {
			stack.push({ kind: "template" });
			i += 1;
			continue;
		}
		if (char === "{") {
			top.depth += 1;
			i += 1;
			continue;
		}
		if (char === "}") {
			if (top.depth === 0 && top.interpolation) stack.pop();
			else top.depth -= 1;
			i += 1;
			continue;
		}
		i += 1;
	}
	return out.join("");
}

export function lineOf(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < source.length; i++) {
		if (source[i] === "\n") line += 1;
	}
	return line;
}
