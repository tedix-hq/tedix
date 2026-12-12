import {
	type ToolJsonSchema,
	ToolJsonSchemaSchema,
} from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";

export type JsonObject = Record<string, unknown>;

export function schemaTypeIncludes(
	schema: JsonObject,
	typeName: string,
): boolean {
	const type = schema.type;
	return Array.isArray(type) ? type.includes(typeName) : type === typeName;
}

export function composedBranches(schema: JsonObject): JsonObject[] {
	return ["allOf", "anyOf", "oneOf"].flatMap((key) => {
		const value = schema[key];
		if (!Array.isArray(value)) return [];
		return value.filter(isRecord);
	});
}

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

export function withoutUndefined(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(withoutUndefined);
	if (!isRecord(value)) return value;
	const out: JsonObject = {};
	for (const [key, child] of Object.entries(value)) {
		if (child !== undefined) out[key] = withoutUndefined(child);
	}
	return out;
}

function withNullableType(schema: JsonObject): JsonObject {
	if (schema.nullable !== true) return schema;
	const out = { ...schema };
	delete out.nullable;
	const type = out.type;
	if (typeof type === "string") {
		out.type = type === "null" ? "null" : [type, "null"];
	} else if (Array.isArray(type)) {
		out.type = type.includes("null") ? type : [...type, "null"];
	} else if (Array.isArray(out.anyOf)) {
		const hasNull = out.anyOf.some(
			(entry) => isRecord(entry) && entry.type === "null",
		);
		if (!hasNull) out.anyOf = [...out.anyOf, { type: "null" }];
	} else if (Array.isArray(out.oneOf)) {
		const hasNull = out.oneOf.some(
			(entry) => isRecord(entry) && entry.type === "null",
		);
		if (!hasNull) out.oneOf = [...out.oneOf, { type: "null" }];
	} else {
		out.anyOf = [{ ...out }, { type: "null" }];
	}
	return out;
}

export function normalizeOpenApiSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(normalizeOpenApiSchema);
	if (!isRecord(schema)) return schema;

	let out: JsonObject = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === "nullable") continue;
		if (key === "example") {
			if (schema.examples === undefined) out.examples = [value];
			continue;
		}
		out[key] = normalizeOpenApiSchema(value);
	}

	out = withNullableType(out);
	if (Array.isArray(out.enum) && out.enum.includes(null)) {
		const type = out.type;
		if (typeof type === "string" && type !== "null") {
			out.type = [type, "null"];
		} else if (Array.isArray(type) && !type.includes("null")) {
			out.type = [...type, "null"];
		}
	}
	return out;
}

function jsonSchemaObject(schema: unknown): JsonObject {
	const derefed = isRecord(schema)
		? (normalizeOpenApiSchema(schema) as JsonObject)
		: {};
	return derefed;
}

function addNullToSchema(schema: unknown): unknown {
	if (!isRecord(schema)) return schema;
	const out = { ...schema };
	if (Array.isArray(out.enum) && !out.enum.includes(null)) {
		out.enum = [...out.enum, null];
	}

	const type = out.type;
	if (typeof type === "string") {
		out.type = type === "null" ? "null" : [type, "null"];
		return out;
	}
	if (Array.isArray(type)) {
		out.type = type.includes("null") ? type : [...type, "null"];
		return out;
	}
	if (Array.isArray(out.anyOf)) {
		const hasNull = out.anyOf.some(
			(entry) => isRecord(entry) && entry.type === "null",
		);
		out.anyOf = hasNull ? out.anyOf : [...out.anyOf, { type: "null" }];
		return out;
	}
	if (Array.isArray(out.oneOf)) {
		const hasNull = out.oneOf.some(
			(entry) => isRecord(entry) && entry.type === "null",
		);
		out.oneOf = hasNull ? out.oneOf : [...out.oneOf, { type: "null" }];
		return out;
	}

	out.anyOf = [{ ...out }, { type: "null" }];
	return out;
}

function allowNullForOptionalOutputProperties(schema: unknown): unknown {
	if (Array.isArray(schema)) {
		return schema.map(allowNullForOptionalOutputProperties);
	}
	if (!isRecord(schema)) return schema;

	const out: JsonObject = {};
	for (const [key, value] of Object.entries(schema)) {
		if (key === "properties" && isRecord(value)) {
			const required = new Set(
				Array.isArray(schema.required)
					? schema.required.filter(
							(field): field is string => typeof field === "string",
						)
					: [],
			);
			const properties: JsonObject = {};
			for (const [propertyName, propertySchema] of Object.entries(value)) {
				const normalizedProperty =
					allowNullForOptionalOutputProperties(propertySchema);
				properties[propertyName] = required.has(propertyName)
					? normalizedProperty
					: addNullToSchema(normalizedProperty);
			}
			out.properties = properties;
			continue;
		}
		out[key] = allowNullForOptionalOutputProperties(value);
	}
	return out;
}

const OUTPUT_ONLY_CONSTRAINT_KEYS = new Set([
	"const",
	"enum",
	"exclusiveMaximum",
	"exclusiveMinimum",
	"format",
	"maxItems",
	"maxLength",
	"maxProperties",
	"maximum",
	"minItems",
	"minLength",
	"minProperties",
	"minimum",
	"multipleOf",
	"pattern",
	"required",
	"uniqueItems",
]);

const EXTERNAL_INPUT_CONSTRAINT_KEYS = new Set(["const", "enum"]);

export function loosenExternalInputSchema(
	schema: unknown,
	options: { stripBinaryFormat?: boolean } = {},
): unknown {
	if (Array.isArray(schema)) {
		return schema.map((item) => loosenExternalInputSchema(item, options));
	}
	if (!isRecord(schema)) return schema;

	const out: JsonObject = {};
	for (const [key, value] of Object.entries(schema)) {
		if (EXTERNAL_INPUT_CONSTRAINT_KEYS.has(key)) continue;
		if (
			options.stripBinaryFormat === true &&
			key === "format" &&
			value === "binary" &&
			(schemaTypeIncludes(schema, "string") || schema.type === undefined)
		) {
			continue;
		}
		out[key] = loosenExternalInputSchema(value, options);
	}
	return out;
}

function loosenExternalOutputType(type: unknown): unknown {
	const values =
		typeof type === "string" ? [type] : Array.isArray(type) ? [...type] : null;
	if (!values) return type;

	const widened = new Set(values);
	if (
		widened.has("integer") ||
		widened.has("number") ||
		widened.has("boolean")
	) {
		widened.add("string");
	}
	return typeof type === "string" && widened.size === 1 ? type : [...widened];
}

function loosenExternalOutputSchema(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(loosenExternalOutputSchema);
	if (!isRecord(schema)) return schema;

	const out: JsonObject = {};
	for (const [key, value] of Object.entries(schema)) {
		if (OUTPUT_ONLY_CONSTRAINT_KEYS.has(key)) continue;
		if (key === "oneOf") {
			out.anyOf = loosenExternalOutputSchema(value);
			continue;
		}
		out[key] =
			key === "type"
				? loosenExternalOutputType(value)
				: loosenExternalOutputSchema(value);
	}

	// External responses may contain OData annotations and derived properties.
	// SDK-oriented specs often type additionalProperties as object, including on
	// allOf base classes: that wrongly rejects sibling scalar fields. Keep known
	// property types, but allow extension data on resource objects. Typed maps
	// without a property map retain their value schema.
	if (
		isRecord(out.properties) ||
		(out.type === "object" && out.additionalProperties === undefined)
	) {
		out.additionalProperties = true;
	}

	return out;
}

export function structuredOutputSchema(schema: unknown): ToolJsonSchema | null {
	const raw = loosenExternalOutputSchema(
		allowNullForOptionalOutputProperties(jsonSchemaObject(schema)),
	) as JsonObject;
	return ToolJsonSchemaSchema.parse(raw);
}

function binaryFileInputSchema(description: unknown): JsonObject {
	const baseDescription =
		typeof description === "string" && description.trim()
			? `${description.trim()} Supply a data URL, raw base64 string, an object with {content|data|base64, filename, mimeType}, or {parts, filename} to merge PDF parts in order before upload.`
			: "File bytes as a data URL, raw base64 string, an object with {content|data|base64, filename, mimeType}, or {parts, filename} to merge PDF parts in order before upload.";
	return {
		anyOf: [
			{
				type: "string",
				format: "binary",
				description: baseDescription,
			},
			{
				type: "object",
				description: baseDescription,
				properties: {
					content: { type: "string", description: "Base64 bytes or data URL." },
					data: { type: "string", description: "Base64 bytes or data URL." },
					base64: { type: "string", description: "Base64 bytes." },
					filename: { type: "string" },
					name: { type: "string" },
					mimeType: { type: "string" },
					type: { type: "string" },
					parts: {
						type: "array",
						minItems: 1,
						maxItems: 20,
						description:
							"PDF files to merge in order before upload. Each item accepts base64 or a file object.",
						items: {
							anyOf: [
								{
									type: "string",
									description: "PDF bytes as base64 or a data URL.",
								},
								{
									type: "object",
									properties: {
										content: { type: "string" },
										data: { type: "string" },
										base64: { type: "string" },
										filename: { type: "string" },
										mimeType: { type: "string" },
									},
									additionalProperties: true,
								},
							],
						},
					},
				},
				additionalProperties: true,
			},
		],
	};
}

function isBinarySchema(schema: unknown): boolean {
	if (!isRecord(schema)) return false;
	if (
		schema.format === "binary" &&
		(schemaTypeIncludes(schema, "string") || schema.type === undefined)
	) {
		return true;
	}
	return composedBranches(schema).some(isBinarySchema);
}

export function normalizeBinaryInputSchemas(schema: unknown): unknown {
	if (Array.isArray(schema)) return schema.map(normalizeBinaryInputSchemas);
	if (!isRecord(schema)) return schema;
	if (isBinarySchema(schema)) {
		return binaryFileInputSchema(schema.description);
	}
	const out: JsonObject = {};
	for (const [key, value] of Object.entries(schema)) {
		out[key] = normalizeBinaryInputSchemas(value);
	}
	return out;
}

export function collectTopLevelFileParams(schema: unknown): string[] {
	if (!isRecord(schema)) return [];
	if (isRecord(schema.properties)) {
		return Object.entries(schema.properties)
			.filter(([, property]) => isBinarySchema(property))
			.map(([name]) => name);
	}
	return isBinarySchema(schema) ? ["body"] : [];
}

export function requestBodyParamForSchema(schema: unknown): string | null {
	if (!schema) return null;
	const normalized = normalizeOpenApiSchema(schema);
	if (isRecord(normalized) && isRecord(normalized.properties)) return null;
	return "body";
}

export function binaryResponseOutputSchema(): ToolJsonSchema {
	return ToolJsonSchemaSchema.parse({
		type: "object",
		properties: {
			filename: { type: ["string", "null"] },
			mimeType: { type: "string" },
			base64encoded: { type: "boolean" },
			content: { type: "string" },
			pageCount: { type: "integer", minimum: 1 },
		},
		required: ["mimeType", "base64encoded", "content"],
		additionalProperties: true,
	});
}
