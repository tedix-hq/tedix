import { parse, type Expression } from "acorn";

/**
 * The program with comments and string literals blanked out, plus the values
 * of its plain string literals. Template literals are blanked whole.
 */
export function maskCodeModeLiterals(
	code: string,
	preserveQuotes = false,
): {
	masked: string;
	strings: string[];
	dynamicTemplate: boolean;
} {
	let masked = "";
	let dynamicTemplate = false;
	const strings: string[] = [];
	let index = 0;
	while (index < code.length) {
		const char = code[index]!;
		const next = code[index + 1];
		if (char === "/" && (next === "/" || next === "*")) {
			const end =
				next === "/"
					? code.indexOf("\n", index)
					: code.indexOf("*/", index + 2) + 2;
			const stop = end <= index ? code.length : end;
			masked += " ".repeat(stop - index);
			index = stop;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") {
			let cursor = index + 1;
			let value = "";
			while (cursor < code.length && code[cursor] !== char) {
				if (code[cursor] === "\\") {
					value += code[cursor + 1] ?? "";
					cursor += 2;
				} else {
					value += code[cursor];
					cursor++;
				}
			}
			if (char !== "`") strings.push(value);
			const stop = Math.min(cursor + 1, code.length);
			if (char === "`" && value.includes("${")) dynamicTemplate = true;
			masked += preserveQuotes
				? char + " ".repeat(Math.max(0, stop - index - 2)) + char
				: " ".repeat(stop - index);
			index = stop;
			continue;
		}
		masked += char;
		index++;
	}
	return { masked, strings, dynamicTemplate };
}

/** Text between an opening parenthesis (already consumed) and its match. */
function balancedArgument(code: string, from: number): string | null {
	let depth = 1;
	let quote: string | null = null;
	for (let index = from; index < code.length; index++) {
		const char = code[index]!;
		if (quote) {
			if (char === "\\") index++;
			else if (char === quote) quote = null;
			continue;
		}
		if (char === '"' || char === "'" || char === "`") quote = char;
		else if (char === "(") depth++;
		else if (char === ")" && --depth === 0) return code.slice(from, index);
	}
	return null;
}

/** Read constant syntax only; evaluating even one expression could run caller code. */
function discoveryLiteralValue(node: Expression, depth = 0): unknown {
	if (depth > 32) throw new Error("Discovery literal is too deeply nested");
	if (node.type === "Literal") {
		if (
			node.value === null ||
			["string", "number", "boolean"].includes(typeof node.value)
		)
			return node.value;
	} else if (node.type === "ObjectExpression") {
		const value: Record<string, unknown> = Object.create(null);
		for (const property of node.properties) {
			if (
				property.type !== "Property" ||
				property.kind !== "init" ||
				property.computed ||
				property.method ||
				property.shorthand
			)
				throw new Error("Discovery property is not constant");
			const key =
				property.key.type === "Identifier"
					? property.key.name
					: property.key.type === "Literal" &&
						  typeof property.key.value === "string"
						? property.key.value
						: null;
			if (key === null || key === "__proto__" || Object.hasOwn(value, key))
				throw new Error("Discovery property is ambiguous");
			value[key] = discoveryLiteralValue(property.value, depth + 1);
		}
		return value;
	} else if (node.type === "ArrayExpression") {
		return node.elements.map((element) => {
			if (!element || element.type === "SpreadElement")
				throw new Error("Discovery array is not constant");
			return discoveryLiteralValue(element, depth + 1);
		});
	} else if (
		node.type === "UnaryExpression" &&
		(node.operator === "-" || node.operator === "+") &&
		node.argument.type === "Literal" &&
		typeof node.argument.value === "number"
	) {
		return node.operator === "-" ? -node.argument.value : node.argument.value;
	}
	throw new Error("Discovery argument is not constant");
}

/** Read the constant argument after an opening parenthesis, or return undefined. */
export function readDiscoveryLiteralArgument(
	code: string,
	from: number,
): unknown {
	const argument = balancedArgument(code, from);
	if (argument === null) return undefined;
	try {
		const program = parse(`(${argument}\n)`, { ecmaVersion: "latest" });
		const statement = program.body[0];
		if (program.body.length !== 1 || statement?.type !== "ExpressionStatement")
			return undefined;
		return discoveryLiteralValue(statement.expression);
	} catch {
		return undefined;
	}
}
