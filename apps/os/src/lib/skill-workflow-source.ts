export const WORKFLOW_SOURCE_PATH = "scripts/workflow.ts";

type MaskMode = "code" | "expr" | "line" | "block" | "sq" | "dq" | "tpl";

/** Blank strings, templates and comments without shifting source offsets. */
export function maskSource(source: string): string {
	const out = source.split("");
	const stack: { mode: MaskMode; depth: number }[] = [
		{ mode: "code", depth: 0 },
	];
	const top = () => stack[stack.length - 1]!;
	const blank = (index: number) => {
		if (out[index] !== "\n") out[index] = " ";
	};
	let i = 0;
	while (i < out.length) {
		const frame = top();
		const c = out[i]!;
		const n = out[i + 1];
		switch (frame.mode) {
			case "code":
			case "expr": {
				if (c === "/" && n === "/") {
					blank(i);
					blank(i + 1);
					stack.push({ mode: "line", depth: 0 });
					i += 2;
					continue;
				}
				if (c === "/" && n === "*") {
					blank(i);
					blank(i + 1);
					stack.push({ mode: "block", depth: 0 });
					i += 2;
					continue;
				}
				if (c === "'") {
					stack.push({ mode: "sq", depth: 0 });
					i++;
					continue;
				}
				if (c === '"') {
					stack.push({ mode: "dq", depth: 0 });
					i++;
					continue;
				}
				if (c === "`") {
					stack.push({ mode: "tpl", depth: 0 });
					i++;
					continue;
				}
				if (c === "{") frame.depth += 1;
				else if (c === "}") {
					if (frame.mode === "expr" && frame.depth === 0) {
						stack.pop();
						blank(i);
						i++;
						continue;
					}
					if (frame.depth > 0) frame.depth -= 1;
				}
				i++;
				continue;
			}
			case "line": {
				if (c === "\n") stack.pop();
				else blank(i);
				i++;
				continue;
			}
			case "block": {
				if (c === "*" && n === "/") {
					stack.pop();
					blank(i);
					blank(i + 1);
					i += 2;
					continue;
				}
				blank(i);
				i++;
				continue;
			}
			case "sq":
			case "dq": {
				const quote = frame.mode === "sq" ? "'" : '"';
				if (c === "\\") {
					blank(i);
					blank(i + 1);
					i += 2;
					continue;
				}
				blank(i);
				if (c === quote || c === "\n") stack.pop();
				i++;
				continue;
			}
			case "tpl": {
				if (c === "\\") {
					blank(i);
					blank(i + 1);
					i += 2;
					continue;
				}
				if (c === "`") {
					stack.pop();
					blank(i);
					i++;
					continue;
				}
				if (c === "$" && n === "{") {
					stack.push({ mode: "expr", depth: 0 });
					blank(i);
					blank(i + 1);
					i += 2;
					continue;
				}
				blank(i);
				i++;
				continue;
			}
		}
	}
	return out.join("");
}

export function matchParen(masked: string, openIndex: number): number {
	let depth = 0;
	for (let i = openIndex; i < masked.length; i++) {
		if (masked[i] === "(") depth += 1;
		else if (masked[i] === ")") {
			depth -= 1;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/** Top-level argument spans inside one call's parentheses (masked). */
export function splitArgs(
	masked: string,
	open: number,
	close: number,
): { start: number; end: number }[] {
	const args: { start: number; end: number }[] = [];
	let depth = 0;
	let argStart = open + 1;
	for (let i = open + 1; i < close; i++) {
		const c = masked[i];
		if (c === "(" || c === "[" || c === "{") depth += 1;
		else if (c === ")" || c === "]" || c === "}") depth -= 1;
		else if (c === "," && depth === 0) {
			args.push({ start: argStart, end: i });
			argStart = i + 1;
		}
	}
	if (masked.slice(argStart, close).trim().length > 0)
		args.push({ start: argStart, end: close });
	return args;
}

const LOOP_HEADER =
	/\bfor\s*\(|\bwhile\s*\(|\.(forEach|map|flatMap|filter|reduce|reduceRight|some|every|find|findIndex|findLast)\s*\(|\bdo\s*$/;
const BRANCH_HEADER = /\bif\s*\(|\belse\b|\bcatch\b|\bswitch\s*\(/;

type ScopeBlock = {
	start: number;
	end: number;
	loop: boolean;
	branch: boolean;
};

/**
 * `{`/`}` scope blocks with their opener's header classified. Semicolons only
 * split a header at paren depth 0, so a `for (…;…;…)` header survives.
 */
export function scopeBlocks(masked: string): ScopeBlock[] {
	const blocks: ScopeBlock[] = [];
	const open: { index: number; loop: boolean; branch: boolean }[] = [];
	let parenDepth = 0;
	let boundary = 0;
	for (let i = 0; i < masked.length; i++) {
		const c = masked[i];
		if (c === "(") parenDepth += 1;
		else if (c === ")") parenDepth = Math.max(0, parenDepth - 1);
		else if (c === ";" && parenDepth === 0) boundary = i + 1;
		else if (c === "{") {
			const header = masked.slice(boundary, i);
			open.push({
				index: i,
				loop: LOOP_HEADER.test(header),
				branch: BRANCH_HEADER.test(header),
			});
			boundary = i + 1;
		} else if (c === "}") {
			const block = open.pop();
			if (block) {
				blocks.push({
					start: block.index,
					end: i,
					loop: block.loop,
					branch: block.branch,
				});
			}
			boundary = i + 1;
		}
	}
	return blocks;
}

export function enclosing(
	blocks: ScopeBlock[],
	index: number,
): { loop: boolean; branch: boolean } {
	let loop = false;
	let branch = false;
	for (const block of blocks) {
		if (block.start < index && index < block.end) {
			loop ||= block.loop;
			branch ||= block.branch;
		}
	}
	return { loop, branch };
}

export function lineOf(source: string, index: number): number {
	let line = 1;
	for (let i = 0; i < index && i < source.length; i++)
		if (source[i] === "\n") line += 1;
	return line;
}
