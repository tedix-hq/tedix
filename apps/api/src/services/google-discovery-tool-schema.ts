import type {
	ToolInputJsonSchema,
	ToolJsonSchema,
} from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type {
	GoogleDiscoveryDocument,
	GoogleOperation,
	GoogleParameter,
} from "./google-discovery-document";

type JsonObject = Record<string, unknown>;

function discoverySchemaToJsonSchema(
	doc: GoogleDiscoveryDocument,
	schema: unknown,
	seen = new Set<string>(),
): JsonObject {
	if (!isRecord(schema)) return {};
	const ref = typeof schema.$ref === "string" ? schema.$ref : null;
	if (ref) {
		if (seen.has(ref)) return {};
		const next = doc.schemas?.[ref];
		return discoverySchemaToJsonSchema(doc, next, new Set([...seen, ref]));
	}

	const out: JsonObject = {};
	if (typeof schema.description === "string")
		out.description = schema.description;
	if (typeof schema.type === "string") out.type = schema.type;
	if (typeof schema.format === "string") out.format = schema.format;
	if (Array.isArray(schema.enum)) out.enum = schema.enum;
	if (isRecord(schema.items)) {
		out.items = discoverySchemaToJsonSchema(doc, schema.items, seen);
	}
	if (isRecord(schema.properties)) {
		out.type = "object";
		out.properties = Object.fromEntries(
			Object.entries(schema.properties).map(([key, property]) => [
				key,
				discoverySchemaToJsonSchema(doc, property, seen),
			]),
		);
	}
	if (schema.additionalProperties !== undefined) {
		out.additionalProperties =
			typeof schema.additionalProperties === "boolean"
				? schema.additionalProperties
				: isRecord(schema.additionalProperties)
					? discoverySchemaToJsonSchema(doc, schema.additionalProperties, seen)
					: true;
	}
	return out;
}

function parameterSchema(parameter: GoogleParameter): JsonObject {
	const type = parameter.repeated ? "array" : (parameter.type ?? "string");
	const itemSchema: JsonObject = {
		type: parameter.type ?? "string",
		...(parameter.format ? { format: parameter.format } : {}),
		...(parameter.enum ? { enum: parameter.enum } : {}),
	};
	return {
		type,
		...(parameter.description ? { description: parameter.description } : {}),
		...(parameter.default !== undefined ? { default: parameter.default } : {}),
		...(parameter.repeated ? { items: itemSchema } : {}),
		...(!parameter.repeated && parameter.format
			? { format: parameter.format }
			: {}),
		...(!parameter.repeated && parameter.enum ? { enum: parameter.enum } : {}),
	};
}

export function inputSchemaForOperation(
	operation: GoogleOperation,
	staticParamNames: ReadonlySet<string>,
): ToolInputJsonSchema {
	const properties: Record<string, JsonObject> = {};
	const required: string[] = [];

	for (const [name, parameter] of Object.entries(
		operation.method.parameters ?? {},
	)) {
		if (staticParamNames.has(name)) continue;
		properties[name] = parameterSchema(parameter);
		if (parameter.required) required.push(name);
	}

	if (operation.method.request?.$ref) {
		properties.body = discoverySchemaToJsonSchema(operation.doc, {
			$ref: operation.method.request.$ref,
		});
		required.push("body");
	}

	return {
		type: "object",
		properties,
		...(required.length > 0 ? { required } : {}),
		additionalProperties: false,
	} as ToolInputJsonSchema;
}

export function outputSchemaForOperation(
	operation: GoogleOperation,
): ToolJsonSchema | null {
	const responseRef = operation.method.response?.$ref;
	if (!responseRef) return null;
	return discoverySchemaToJsonSchema(operation.doc, {
		$ref: responseRef,
	}) as ToolJsonSchema;
}
