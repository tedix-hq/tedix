import { parse as parseSource } from "@babel/parser";

/** Only the structural AST fields used by the authoring checks. */
export interface WorkflowAstNode {
	type: string;
	[key: string]: unknown;
}

export function isAstNode(value: unknown): value is WorkflowAstNode {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as { type?: unknown }).type === "string" &&
		// Attached comment trivia (leadingComments & friends) never holds code.
		!(value as { type: string }).type.startsWith("Comment")
	);
}

export function childAstNodes(node: WorkflowAstNode): WorkflowAstNode[] {
	const children: WorkflowAstNode[] = [];
	for (const value of Object.values(node)) {
		if (Array.isArray(value)) {
			for (const item of value) if (isAstNode(item)) children.push(item);
		} else if (isAstNode(value)) {
			children.push(value);
		}
	}
	return children;
}

export function walkAst(
	node: WorkflowAstNode,
	visit: (node: WorkflowAstNode) => void,
) {
	visit(node);
	for (const child of childAstNodes(node)) walkAst(child, visit);
}

export function nodeArray(node: WorkflowAstNode | undefined, field: string) {
	const value = node?.[field];
	if (!Array.isArray(value)) return [] as WorkflowAstNode[];
	return value.filter(isAstNode);
}

/** Parse a workflow snapshot as a TypeScript module, tolerating recovery. */
export function parseWorkflowModule(source: string): {
	body: WorkflowAstNode[];
	syntaxError: string | null;
} {
	try {
		const file = parseSource(source, {
			sourceType: "module",
			plugins: ["typescript"],
			errorRecovery: true,
			allowUndeclaredExports: true,
		});
		return {
			body: nodeArray(file.program as unknown as WorkflowAstNode, "body"),
			syntaxError: file.errors?.[0]?.message ?? null,
		};
	} catch (error) {
		return {
			body: [],
			syntaxError: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Unwrap expressions the runtime erases: `as T`, `satisfies T`, `x!`. */
function unwrapExpression(node: WorkflowAstNode): WorkflowAstNode {
	let current = node;
	while (
		current.type === "TSAsExpression" ||
		current.type === "TSSatisfiesExpression" ||
		current.type === "TSNonNullExpression" ||
		current.type === "ParenthesizedExpression"
	) {
		const inner = current.expression;
		if (!isAstNode(inner)) return current;
		current = inner;
	}
	return current;
}

/** Top-level `const x = …` / `function x()` bindings, for resolving identifiers. */
export function collectTopLevelBindings(body: WorkflowAstNode[]) {
	const bindings = new Map<string, WorkflowAstNode>();
	for (const stmt of body) {
		if (stmt.type === "VariableDeclaration") {
			for (const decl of nodeArray(stmt, "declarations")) {
				const id = decl.id;
				if (isAstNode(id) && id.type === "Identifier" && isAstNode(decl.init)) {
					bindings.set(id.name as string, decl.init);
				}
			}
		} else if (
			(stmt.type === "FunctionDeclaration" ||
				stmt.type === "ClassDeclaration") &&
			isAstNode(stmt.id)
		) {
			bindings.set(stmt.id.name as string, stmt);
		}
	}
	return bindings;
}

function resolveBinding(
	node: WorkflowAstNode,
	bindings: Map<string, WorkflowAstNode>,
	depth = 0,
): WorkflowAstNode {
	const unwrapped = unwrapExpression(node);
	if (unwrapped.type !== "Identifier" || depth > 4) return unwrapped;
	const bound = bindings.get(unwrapped.name as string);
	if (!bound || bound === unwrapped) return unwrapped;
	return resolveBinding(bound, bindings, depth + 1);
}

export function resolveObjectExpression(
	node: WorkflowAstNode,
	bindings: Map<string, WorkflowAstNode>,
): WorkflowAstNode | null {
	const resolved = resolveBinding(node, bindings);
	return resolved.type === "ObjectExpression" ? resolved : null;
}

function isFunctionNode(node: WorkflowAstNode): boolean {
	return (
		node.type === "FunctionDeclaration" ||
		node.type === "FunctionExpression" ||
		node.type === "ArrowFunctionExpression" ||
		node.type === "ObjectMethod" ||
		node.type === "ClassMethod" ||
		node.type === "ClassPrivateMethod"
	);
}

function resolveFunctionValue(
	node: WorkflowAstNode,
	bindings: Map<string, WorkflowAstNode>,
): WorkflowAstNode | null {
	const resolved = resolveBinding(node, bindings);
	return isFunctionNode(resolved) ? resolved : null;
}

/** The static name of an object member key, or null for computed keys. */
function staticMemberName(member: WorkflowAstNode): string | null {
	if (member.computed === true) return null;
	const key = member.key;
	if (!isAstNode(key)) return null;
	if (key.type === "Identifier") return key.name as string;
	if (key.type === "StringLiteral" || key.type === "NumericLiteral") {
		return String(key.value);
	}
	return null;
}

/**
 * Find the provable `run` function on the default-export object. Resolves
 * identifier spreads and `run: someFn` references through top-level bindings —
 * an unresolvable member simply leaves `run` unproven (same verdict the old
 * text scan produced).
 */
export function findRunFunction(
	objectNode: WorkflowAstNode,
	bindings: Map<string, WorkflowAstNode>,
	depth = 0,
): WorkflowAstNode | null {
	for (const member of nodeArray(objectNode, "properties")) {
		if (member.type === "SpreadElement") {
			if (depth >= 4) continue;
			const spread = resolveObjectExpression(
				member.argument as WorkflowAstNode,
				bindings,
			);
			const nested = spread && findRunFunction(spread, bindings, depth + 1);
			if (nested) return nested;
			continue;
		}
		if (staticMemberName(member) !== "run") continue;
		if (member.type === "ObjectMethod") return member;
		if (member.type === "ObjectProperty" && isAstNode(member.value)) {
			const fn = resolveFunctionValue(member.value, bindings);
			return fn; // a `run` member that is not a provable function fails shape
		}
	}
	return null;
}

/**
 * The default-exported expression: `export default <expr>`,
 * `export { x as default }`, or the CJS assignments `module.exports =` /
 * `exports.default =` — the same set the regexes accepted.
 */
export function findDefaultExportValue(
	body: WorkflowAstNode[],
): WorkflowAstNode | null {
	for (const stmt of body) {
		if (
			stmt.type === "ExportDefaultDeclaration" &&
			isAstNode(stmt.declaration)
		) {
			return stmt.declaration;
		}
		if (stmt.type === "ExportNamedDeclaration" && !isAstNode(stmt.source)) {
			for (const spec of nodeArray(stmt, "specifiers")) {
				const exported = spec.exported;
				if (
					isAstNode(exported) &&
					exported.type === "Identifier" &&
					exported.name === "default" &&
					isAstNode(spec.local)
				) {
					return spec.local;
				}
			}
		}
		if (stmt.type === "ExpressionStatement") {
			const expr = stmt.expression;
			if (!isAstNode(expr) || expr.type !== "AssignmentExpression") continue;
			if (isCjsDefaultTarget(expr.left)) {
				return expr.right as WorkflowAstNode;
			}
		}
	}
	return null;

	function isCjsDefaultTarget(node: unknown): boolean {
		if (!isAstNode(node) || node.type !== "MemberExpression") return false;
		if (node.computed === true) return false;
		const object = node.object;
		const property = node.property;
		if (!isAstNode(object) || !isAstNode(property)) return false;
		if (object.type !== "Identifier" || property.type !== "Identifier") {
			return false;
		}
		return (
			(object.name === "module" && property.name === "exports") ||
			(object.name === "exports" && property.name === "default")
		);
	}
}

/** Bare globals and globalThis members, excluding ordinary object methods. */
export function ambientGlobalCallName(node: WorkflowAstNode): string | null {
	if (node.type !== "CallExpression" && node.type !== "NewExpression")
		return null;
	const callee = node.callee;
	if (!isAstNode(callee)) return null;
	if (callee.type === "Identifier") return callee.name as string;
	if (callee.type === "MemberExpression" && callee.computed !== true) {
		const object = callee.object;
		const property = callee.property;
		if (
			isAstNode(object) &&
			object.type === "Identifier" &&
			object.name === "globalThis" &&
			isAstNode(property) &&
			property.type === "Identifier"
		)
			return property.name as string;
	}
	return null;
}

/** `step.do(…)` calls — any chain ending in `.step.do(` counts, as before. */
export function isStepDoCall(node: WorkflowAstNode): boolean {
	if (node.type !== "CallExpression" || node.optional === true) return false;
	const callee = node.callee;
	if (
		!isAstNode(callee) ||
		callee.type !== "MemberExpression" ||
		callee.computed === true
	) {
		return false;
	}
	const property = callee.property;
	const object = callee.object;
	if (!isAstNode(property) || !isAstNode(object)) return false;
	const isDo =
		property.type === "Identifier"
			? property.name === "do"
			: property.type === "StringLiteral" && property.value === "do";
	if (!isDo) return false;
	if (object.type === "Identifier") return object.name === "step";
	if (object.type === "MemberExpression" && object.computed !== true) {
		const inner = object.property;
		return (
			isAstNode(inner) && inner.type === "Identifier" && inner.name === "step"
		);
	}
	return false;
}

/** An import/export-from declaration erased entirely at compile time. */
export function isTypeOnlyModuleTransfer(node: WorkflowAstNode): boolean {
	if (node.importKind === "type" || node.exportKind === "type") return true;
	const specifiers = nodeArray(node, "specifiers");
	return (
		specifiers.length > 0 &&
		specifiers.every(
			(spec) => spec.importKind === "type" || spec.exportKind === "type",
		)
	);
}

/**
 * Node types whose contents never evaluate at module load: function bodies
 * (unless invoked immediately), class member initializers, and type-only
 * declarations.
 */
const NOT_EAGER_NODES = new Set([
	"FunctionDeclaration",
	"FunctionExpression",
	"ArrowFunctionExpression",
	"ObjectMethod",
	"ClassMethod",
	"ClassPrivateMethod",
	"ClassProperty",
	"ClassPrivateProperty",
	"ClassAccessorProperty",
	"TSInterfaceDeclaration",
	"TSTypeAliasDeclaration",
	"TSTypeAnnotation",
	"TSTypeParameterDeclaration",
	"TSTypeParameterInstantiation",
	"TSTypeParameter",
	"TSDeclareFunction",
	"TSDeclareMethod",
]);

/**
 * Scan a top-level statement for side-effect calls that evaluate when the
 * module loads. Descends into everything an evaluator would run — `if`/`for`/
 * `try` bodies, object literals, static blocks, and immediately-invoked
 * functions — but never into a dormant function body. This closes the
 * brace-deletion gap where `if (x) { fetch() }` scanned clean.
 */
export function collectEagerSideEffects(
	stmt: WorkflowAstNode,
	hits: Set<string>,
	ambient: ReadonlySet<string>,
	labels: Readonly<Record<string, string>>,
) {
	const visit = (node: WorkflowAstNode) => {
		// Boundaries stop entry too: a dormant function or class-member body
		// never evaluates at module load. The callee special-case below is the
		// only eager re-entry (an immediately-invoked function).
		if (NOT_EAGER_NODES.has(unwrapExpression(node).type)) return;
		const name = ambientGlobalCallName(node);
		if (name && ambient.has(name)) hits.add(labels[name] ?? name);
		for (const child of childAstNodes(node)) {
			const unwrapped = unwrapExpression(child);
			if (!NOT_EAGER_NODES.has(unwrapped.type)) {
				visit(child);
				continue;
			}
			// A function that is the direct callee still executes its body now.
			if (
				(node.type === "CallExpression" || node.type === "NewExpression") &&
				child === node.callee
			) {
				for (const inner of childAstNodes(unwrapped)) visit(inner);
			}
		}
	};
	visit(stmt);
}

export function hasWorkflowEligibility(source: string): boolean | null {
	if (!source.trim()) return false;
	const { body } = parseWorkflowModule(source);
	const bindings = collectTopLevelBindings(body);
	const exported = findDefaultExportValue(body);
	if (!exported) return null;
	const object = resolveObjectExpression(exported, bindings);
	if (!object) return null;
	for (const member of nodeArray(object, "properties")) {
		if (staticMemberName(member) === "eligibility") return true;
		// Spreads/computed keys can supply the hook; leave uncertain shapes to runtime.
		if (member.type === "SpreadElement" || member.computed === true) {
			return null;
		}
	}
	return false;
}
