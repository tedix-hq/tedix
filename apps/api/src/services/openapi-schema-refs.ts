import { isRecord } from "@tedix/api-contract/utils/is-record";

export type JsonObject = Record<string, unknown>;

function resolveRef(spec: JsonObject, ref: string): unknown {
	if (!ref.startsWith("#/")) return {};
	let current: unknown = spec;
	for (const part of ref.slice(2).split("/")) {
		if (!isRecord(current)) return {};
		current = current[part.replace(/~1/g, "/").replace(/~0/g, "~")];
	}
	return current;
}

function recursiveRefPlaceholder(ref: string): JsonObject {
	return {
		type: "object",
		additionalProperties: true,
		description: `Recursive OpenAPI schema reference ${ref} omitted to keep the MCP tool schema finite.`,
	};
}

export function derefSchema(
	spec: JsonObject,
	schema: unknown,
	refStack = new Set<string>(),
): unknown {
	if (!isRecord(schema)) return schema;
	if (typeof schema.$ref === "string") {
		const ref = schema.$ref;
		if (refStack.has(ref)) {
			return recursiveRefPlaceholder(ref);
		}
		const nextStack = new Set(refStack);
		nextStack.add(ref);
		return derefSchema(spec, resolveRef(spec, ref), nextStack);
	}
	const out: JsonObject = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === "$ref") continue;
		if (Array.isArray(value)) {
			out[key] = value.map((item) => derefSchema(spec, item, refStack));
		} else if (isRecord(value)) {
			out[key] = derefSchema(spec, value, refStack);
		} else {
			out[key] = value;
		}
	}
	return out;
}
