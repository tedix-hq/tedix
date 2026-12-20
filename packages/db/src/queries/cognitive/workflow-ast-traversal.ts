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
