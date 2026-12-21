import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
	type AstNode,
	childNodes,
	isAstNode,
	lineAt,
	parseModule,
	propertyKeyName,
	stringValue,
	unwrap,
} from "./oxc-ast.ts";

export type QueryKeyFinding = {
	readonly file: string;
	readonly line: number;
	readonly head: string;
	readonly text: string;
};

const SKIP = [
	/\/node_modules\//,
	/\/dist\//,
	/\.d\.ts$/,
	/\.test\.(?:browser\.)?[jt]sx?$/,
	/\.stories\.[jt]sx?$/,
	/routeTree\.gen\.ts$/,
];

export function sourceFiles(directory: string, includeJs = false): string[] {
	return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
		const path = join(directory, entry.name);
		if (SKIP.some((pattern) => pattern.test(path))) return [];
		if (entry.isDirectory()) return sourceFiles(path, includeJs);
		return (includeJs ? /\.[jt]sx?$/ : /\.tsx?$/).test(path) ? [path] : [];
	});
}

/**
 * The literal's namespace head: its first element when that is a string. A key
 * that opens with a spread or an expression has no stable head, so it is
 * reported as `<spread>` / `<dynamic>`.
 */
function headOf(literal: AstNode): string {
	const first = (literal.elements as Array<AstNode | null>)[0];
	if (!first) return "<empty>";
	if (first.type === "SpreadElement") return "<spread>";
	return stringValue(unwrap(first)) ?? "<dynamic>";
}

/**
 * A declaration that exists to BE a query key: `const queryKey = [...]`,
 * `const APPROVALS_QUERY_KEY = [...]`, `const homeRunSetKey = (id) => [...]`,
 * `function workspaceQueryKeys(scope) { … }`. Anything named this way and
 * holding a string-headed array literal is a hand-written key by construction,
 * so hoisting a literal out of the `queryKey:` position is not an escape.
 */
const KEY_NAME_RE = /(?:^queryKeys?$|_QUERY_KEYS?$|Keys?$)/;

/**
 * TanStack methods that take the key POSITIONALLY rather than in an options
 * object, so a literal there never appears after a `queryKey:`.
 */
const POSITIONAL_KEY_METHODS = new Set([
	"setQueryData",
	"setQueriesData",
	"getQueryData",
	"getQueryState",
	"setQueryDefaults",
	"getQueryDefaults",
]);

/**
 * Expressions that resolve to an array literal: `[…]`, `[…] as const`, and both
 * branches of a ternary — `queryKey: isGadget ? ["os-gadget", id] : opts.queryKey`
 * hides a literal from a naive initializer check.
 */
function arrayLiteralsIn(node: unknown): AstNode[] {
	if (!isAstNode(node)) return [];
	const inner = unwrap(node);
	if (inner.type === "ArrayExpression") return [inner];
	if (inner.type === "ConditionalExpression") {
		return [
			...arrayLiteralsIn(inner.consequent),
			...arrayLiteralsIn(inner.alternate),
		];
	}
	return [];
}

function declaredName(node: AstNode): string | undefined {
	// `const queryKey = …` / `function workspaceQueryKeys() {}`: the binding.
	if (
		node.type === "VariableDeclarator" ||
		node.type === "FunctionDeclaration"
	) {
		const name = node.id;
		if (isAstNode(name) && name.type === "Identifier") {
			return typeof name.name === "string" ? name.name : undefined;
		}
		return undefined;
	}
	// A method, on a class or in an object literal — TypeScript treated both as
	// a method declaration carrying the name.
	if (
		node.type === "MethodDefinition" ||
		(node.type === "Property" && node.method === true)
	) {
		return propertyKeyName(node);
	}
	return undefined;
}

export function scanQueryKeySource(
	fileName: string,
	source: string,
): QueryKeyFinding[] {
	const program = parseModule(fileName, source);
	const findings = new Map<number, QueryKeyFinding>();

	const record = (literal: AstNode, label?: string) => {
		const start = literal.start;
		if (findings.has(start)) return;
		const text = source
			.slice(start, literal.end)
			.replace(/\s+/g, " ")
			.slice(0, 80);
		findings.set(start, {
			file: fileName,
			line: lineAt(source, start),
			head: headOf(literal),
			text: label ? `${label} = ${text}` : text,
		});
	};

	/** True while inside a declaration whose NAME says it holds a query key. */
	const visit = (node: AstNode, inKeyDeclaration: boolean): void => {
		// `queryKey: [...]`, including `as const` and either ternary branch.
		if (
			node.type === "Property" &&
			node.method !== true &&
			propertyKeyName(node) === "queryKey"
		) {
			for (const literal of arrayLiteralsIn(node.value)) record(literal);
		}

		// `queryClient.setQueryData([...], next)` — key in argument position.
		if (node.type === "CallExpression") {
			const callee = node.callee;
			// `qc["setQueryData"]` is an element access, which TypeScript never
			// treated as a property access either — only a plain `a.b` counts.
			const method =
				isAstNode(callee) &&
				callee.type === "MemberExpression" &&
				callee.computed !== true &&
				isAstNode(callee.property) &&
				callee.property.type === "Identifier"
					? (callee.property.name as string)
					: isAstNode(callee) && callee.type === "Identifier"
						? (callee.name as string)
						: undefined;
			const first = (node.arguments as unknown[])[0];
			if (method && POSITIONAL_KEY_METHODS.has(method) && first) {
				for (const literal of arrayLiteralsIn(first)) record(literal);
			}
		}

		const name = declaredName(node);
		const keyScope = name !== undefined ? KEY_NAME_RE.test(name) : false;

		// Inside a key-named declaration, a STRING-HEADED array literal is that
		// declaration's key — `const homeRunSetKey = (id) => ["os-home-run-set", id]`
		// and `keys.push(["os-canvas-gadget", …])` alike. The string head is what
		// keeps this narrow: `opaqueKey()` spreading a `Uint8Array` is not a key
		// namespace, and only the `queryKey:` and positional rules above — where
		// the shape is proven by position, not by name — accept any other head.
		const head =
			node.type === "ArrayExpression"
				? (node.elements as Array<AstNode | null>)[0]
				: undefined;
		if (
			(inKeyDeclaration || keyScope) &&
			head != null &&
			stringValue(unwrap(head)) !== undefined
		) {
			record(node, keyScope ? name : undefined);
		}

		for (const child of childNodes(node)) {
			visit(child, name === undefined ? inKeyDeclaration : keyScope);
		}
	};

	visit(program, false);
	return [...findings.values()].sort((a, b) => a.line - b.line);
}
