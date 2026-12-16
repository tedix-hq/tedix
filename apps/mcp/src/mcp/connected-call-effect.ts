import { parse } from "acorn";
import { reviewedConnectedEffect } from "@tedix/api-contract/utils/delegation-autonomy-policy";

type ReviewedEffect = ReturnType<typeof reviewedConnectedEffect>;
type AstNode = { type: string; [key: string]: unknown };

/** POST endpoints of the Cloudflare API that only read. */
const CLOUDFLARE_READ_POST_PATH =
	/^\/accounts\/[A-Za-z0-9]+\/workers\/observability\/telemetry\/(?:query|keys|values)$/;
const CLOUDFLARE_EXECUTE_ARGS = new Set([
	"code",
	"account_id",
	"confirmDestructive",
	"reason",
	"_tedixAccount",
	"_fields",
]);
const REQUEST_OPTION_KEYS = new Set([
	"method",
	"path",
	"query",
	"body",
	"contentType",
	"rawBody",
]);
// Names that reach the global object, a function constructor or a prototype,
// through which code could call the API without a visible literal request.
const FORBIDDEN_NAMES = new Set([
	"constructor",
	"prototype",
	"__proto__",
	"__defineGetter__",
	"__defineSetter__",
	"__lookupGetter__",
	"__lookupSetter__",
	"getPrototypeOf",
	"setPrototypeOf",
	"defineProperty",
	"defineProperties",
	"getOwnPropertyDescriptor",
	"getOwnPropertyDescriptors",
	"globalThis",
	"self",
	"window",
	"global",
	"eval",
	"Function",
	"Reflect",
	"Proxy",
	"WebAssembly",
	"fetch",
	"importScripts",
	"require",
	"process",
	"arguments",
	"caller",
	"callee",
]);
const FORBIDDEN_NODES = new Set([
	"ThisExpression",
	"Super",
	"MetaProperty",
	"ImportExpression",
	"WithStatement",
]);
const MAX_CODE_LENGTH = 100_000;

/**
 * The reviewed effect of one connected call, judged by its arguments where a
 * provider's tool runs code. Unrecognized code keeps the tool's own class.
 */
export function reviewedConnectedCallEffect(input: {
	providerId: string | null;
	toolName: string | undefined;
	args?: Record<string, unknown>;
}): ReviewedEffect {
	const reviewed = reviewedConnectedEffect(input);
	if (reviewed) return reviewed;
	if (
		input.providerId === "cloudflare" &&
		input.toolName === "execute" &&
		input.args
	)
		return cloudflareExecuteEffect(input.args);
	return undefined;
}

/**
 * Read only when every `cloudflare.request` in the code is a literal GET or a
 * literal POST to a read-only endpoint, and nothing else can reach the API.
 */
function cloudflareExecuteEffect(
	args: Record<string, unknown>,
): ReviewedEffect {
	const code = args.code;
	if (typeof code !== "string" || code.length > MAX_CODE_LENGTH)
		return undefined;
	if (Object.keys(args).some((key) => !CLOUDFLARE_EXECUTE_ARGS.has(key)))
		return undefined;
	let program: AstNode;
	try {
		program = parse(code, {
			ecmaVersion: "latest",
			sourceType: "script",
			allowAwaitOutsideFunction: true,
		}) as unknown as AstNode;
	} catch {
		return undefined;
	}
	return visit(program, null, null, "") ? "read" : undefined;
}

function isNode(value: unknown): value is AstNode {
	return (
		!!value &&
		typeof value === "object" &&
		typeof (value as AstNode).type === "string"
	);
}

function visit(
	node: AstNode,
	parent: AstNode | null,
	grandparent: AstNode | null,
	field: string,
): boolean {
	if (FORBIDDEN_NODES.has(node.type)) return false;
	if (node.computed === true) {
		const property = node.property as AstNode | undefined;
		if (
			node.type !== "MemberExpression" ||
			property?.type !== "Literal" ||
			typeof property.value !== "number"
		)
			return false;
	}
	if (node.type === "Literal" && typeof node.value === "string")
		if (FORBIDDEN_NAMES.has(node.value)) return false;
	if (
		node.type === "Identifier" &&
		!identifierAllowed(node, parent, grandparent, field)
	)
		return false;
	if (node.type === "CallExpression" && isCloudflareRequest(node.callee))
		if (!readRequest(node)) return false;
	for (const [key, value] of Object.entries(node)) {
		if (Array.isArray(value)) {
			for (const child of value)
				if (isNode(child) && !visit(child, node, parent, key)) return false;
		} else if (isNode(value) && !visit(value, node, parent, key)) return false;
	}
	return true;
}

function isNameOnly(parent: AstNode | null, field: string): boolean {
	return (
		(parent?.type === "MemberExpression" && field === "property") ||
		(parent?.type === "Property" &&
			field === "key" &&
			parent.shorthand !== true)
	);
}

function identifierAllowed(
	node: AstNode,
	parent: AstNode | null,
	grandparent: AstNode | null,
	field: string,
): boolean {
	const name = node.name as string;
	if (FORBIDDEN_NAMES.has(name)) return false;
	if (name === "cloudflare")
		return (
			isNameOnly(parent, field) ||
			(field === "object" &&
				grandparent?.type === "CallExpression" &&
				grandparent.callee === parent &&
				isCloudflareRequest(parent))
		);
	// The server presets accountId; a rebinding could rewrite a read path.
	if (name === "accountId")
		return isNameOnly(parent, field) || !isBinding(parent, grandparent, field);
	return true;
}

function isBinding(
	parent: AstNode | null,
	grandparent: AstNode | null,
	field: string,
): boolean {
	if (!parent) return false;
	switch (parent.type) {
		case "VariableDeclarator":
			return field === "id";
		case "AssignmentExpression":
		case "AssignmentPattern":
		case "ForInStatement":
		case "ForOfStatement":
			return field === "left";
		case "UpdateExpression":
		case "RestElement":
			return field === "argument";
		case "CatchClause":
			return field === "param";
		case "ArrayPattern":
		case "ObjectPattern":
			return true;
		case "Property":
			return grandparent?.type === "ObjectPattern";
		case "FunctionDeclaration":
		case "FunctionExpression":
		case "ArrowFunctionExpression":
			return field === "params" || field === "id";
		case "ClassDeclaration":
		case "ClassExpression":
			return field === "id";
		default:
			return false;
	}
}

function isCloudflareRequest(callee: unknown): boolean {
	if (!isNode(callee) || callee.type !== "MemberExpression" || callee.computed)
		return false;
	const object = callee.object as AstNode;
	const property = callee.property as AstNode;
	return (
		object.type === "Identifier" &&
		object.name === "cloudflare" &&
		property.type === "Identifier" &&
		property.name === "request"
	);
}

function readRequest(call: AstNode): boolean {
	const [options, ...rest] = call.arguments as AstNode[];
	if (!options || rest.length > 0 || options.type !== "ObjectExpression")
		return false;
	const values = new Map<string, AstNode>();
	for (const property of options.properties as AstNode[]) {
		if (
			property.type !== "Property" ||
			property.kind !== "init" ||
			property.method === true ||
			property.computed === true
		)
			return false;
		const key = property.key as AstNode;
		const name =
			key.type === "Identifier"
				? (key.name as string)
				: key.type === "Literal" && typeof key.value === "string"
					? key.value
					: undefined;
		if (!name || !REQUEST_OPTION_KEYS.has(name) || values.has(name))
			return false;
		values.set(name, property.value as AstNode);
	}
	const method = values.get("method");
	const path = values.get("path");
	if (method?.type !== "Literal" || !path) return false;
	if (method.value === "GET") return true;
	if (method.value !== "POST") return false;
	const literalPath = staticPath(path);
	return (
		literalPath !== undefined && CLOUDFLARE_READ_POST_PATH.test(literalPath)
	);
}

/** A literal path, with the server's preset account id as a placeholder. */
function staticPath(path: AstNode): string | undefined {
	if (path.type === "Literal")
		return typeof path.value === "string" ? path.value : undefined;
	if (path.type !== "TemplateLiteral") return undefined;
	const quasis = path.quasis as Array<{ value: { cooked?: string | null } }>;
	const expressions = path.expressions as AstNode[];
	if (
		expressions.some(
			(expression) =>
				expression.type !== "Identifier" || expression.name !== "accountId",
		)
	)
		return undefined;
	let result = "";
	for (const [index, quasi] of quasis.entries()) {
		if (typeof quasi.value.cooked !== "string") return undefined;
		result += quasi.value.cooked;
		if (index < expressions.length) result += "account";
	}
	return result;
}
