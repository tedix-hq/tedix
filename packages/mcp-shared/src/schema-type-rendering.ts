import { isRecord } from "@tedix/api-contract/utils/is-record";

export const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

export function propertyKey(name: string): string {
	return IDENTIFIER.test(name) ? name : JSON.stringify(name);
}

export function schemaPrimitiveToTs(t: string): string {
	switch (t) {
		case "string":
			return "string";
		case "number":
		case "integer":
			return "number";
		case "boolean":
			return "boolean";
		case "array":
			return "unknown[]";
		case "object":
			return "Record<string, unknown>";
		case "null":
			return "null";
		default:
			return "unknown";
	}
}

export function schemaPropertyToTs(prop: Record<string, unknown>): string {
	const enumValues = prop.enum as unknown[] | undefined;
	if (enumValues && enumValues.length <= 6) {
		return enumValues
			.map((v) => (typeof v === "string" ? JSON.stringify(v) : String(v)))
			.join(" | ");
	}
	const type = prop.type as string | string[] | undefined;
	if (Array.isArray(type)) {
		return type.map((t) => schemaPrimitiveToTs(t)).join(" | ");
	}
	return type ? schemaPrimitiveToTs(type) : "unknown";
}

const MAX_ENUM_MEMBERS = 12;
const MAX_UNION_MEMBERS = 12;
const MAX_OBJECT_FIELDS = 40;

export interface RenderSchemaTypeOptions {
	/** Nesting depth past which a schema renders as `unknown`. */
	maxDepth: number;
	/** Output length past which the whole walk gives up. */
	maxChars: number;
	/** Schema nodes visited past which the whole walk gives up. */
	maxNodes: number;
}

interface Walk extends RenderSchemaTypeOptions {
	root: unknown;
	nodes: number;
	overflow: boolean;
}

/** Literal union, or the members' primitive types when it is too long to list. */
function enumType(values: unknown[], walk: Walk): string {
	if (values.length === 0) return "never";
	if (values.length > MAX_ENUM_MEMBERS) {
		const kinds = new Set(
			values.map((value) => (value === null ? "null" : typeof value)),
		);
		return [...kinds].every((kind) =>
			["string", "number", "boolean", "null"].includes(kind),
		)
			? [...kinds].join(" | ")
			: "unknown";
	}
	return joinBounded(
		values.map((value) => JSON.stringify(value) ?? "unknown"),
		" | ",
		walk,
	);
}

/** Join parts, marking the walk overflowed once the output budget is spent. */
function joinBounded(parts: string[], separator: string, walk: Walk): string {
	const text = parts.join(separator);
	if (text.length > walk.maxChars) walk.overflow = true;
	return walk.overflow ? "unknown" : text;
}

/**
 * Union or intersection without repeats. `unknown` absorbs a union and is the
 * identity of an intersection, so depth-capped members do not print as noise.
 */
function combineTypes(
	parts: string[],
	operator: "|" | "&",
	walk: Walk,
): string {
	const unique = [...new Set(parts)];
	if (operator === "|" && unique.includes("unknown")) return "unknown";
	const members =
		operator === "&" ? unique.filter((part) => part !== "unknown") : unique;
	if (members.length === 0) return "unknown";
	return joinBounded(members, ` ${operator} `, walk);
}

function renderNode(schema: unknown, walk: Walk, depth: number): string {
	if (walk.overflow) return "unknown";
	if (++walk.nodes > walk.maxNodes) {
		walk.overflow = true;
		return "unknown";
	}
	if (!isRecord(schema) || depth >= walk.maxDepth) return "unknown";
	const nested = (value: unknown) => renderNode(value, walk, depth + 1);
	if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/")) {
		let target = walk.root;
		for (const key of schema.$ref.slice(2).split("/")) {
			target = isRecord(target)
				? target[key.replace(/~1/g, "/").replace(/~0/g, "~")]
				: undefined;
		}
		return nested(target);
	}
	if (schema.const !== undefined) return enumType([schema.const], walk);
	if (Array.isArray(schema.enum)) return enumType(schema.enum, walk);
	for (const key of ["anyOf", "oneOf", "allOf"] as const) {
		const members = schema[key];
		if (!Array.isArray(members)) continue;
		// A partial union or intersection would claim a shape the tool lacks.
		if (members.length > MAX_UNION_MEMBERS) return "unknown";
		const parts: string[] = [];
		for (const member of members) {
			parts.push(nested(member));
			if (walk.overflow) return "unknown";
		}
		const combined = combineTypes(parts, key === "allOf" ? "&" : "|", walk);
		return combined.includes(key === "allOf" ? " & " : " | ")
			? `(${combined})`
			: combined;
	}
	if (Array.isArray(schema.type)) {
		if (schema.type.length > MAX_UNION_MEMBERS) return "unknown";
		return combineTypes(
			schema.type.map((type) => nested({ ...schema, type })),
			"|",
			walk,
		);
	}
	switch (schema.type ?? (isRecord(schema.properties) ? "object" : undefined)) {
		case "null":
			return "null";
		case "string":
			return "string";
		case "boolean":
			return "boolean";
		case "number":
		case "integer":
			return "number";
		case "array":
			return `Array<${nested(schema.items)}>`;
		case "object": {
			const required = Array.isArray(schema.required) ? schema.required : [];
			const entries = Object.entries(
				isRecord(schema.properties) ? schema.properties : {},
			);
			const fields: string[] = [];
			let length = 0;
			for (const [key, value] of entries.slice(0, MAX_OBJECT_FIELDS)) {
				const field = `${propertyKey(key)}${required.includes(key) ? "" : "?"}: ${nested(value)}`;
				length += field.length + 2;
				if (walk.overflow || length > walk.maxChars) {
					walk.overflow = true;
					return "unknown";
				}
				fields.push(field);
			}
			// Unlisted fields stay visible as an index signature.
			if (entries.length > MAX_OBJECT_FIELDS)
				fields.push("[key: string]: unknown");
			return fields.length
				? `{ ${fields.join("; ")} }`
				: "Record<string, unknown>";
		}
		default:
			return "unknown";
	}
}

/**
 * Render one schema as a TypeScript type. The walk is bounded by depth, by
 * visited nodes and by output length; past either budget it yields `unknown`.
 * Recursive and unsupported parts stay `unknown`.
 */
export function renderSchemaType(
	schema: unknown,
	options: RenderSchemaTypeOptions,
	root: unknown = schema,
): string {
	const walk: Walk = { ...options, root, nodes: 0, overflow: false };
	const rendered = renderNode(schema, walk, 0);
	return walk.overflow || rendered.length > options.maxChars
		? "unknown"
		: rendered;
}

/** Retry with less nesting until the rendering fits `maxChars`. */
export function fittedSchemaType(
	schema: unknown,
	maxChars: number,
	root: unknown = schema,
): string {
	for (const maxDepth of [6, 4, 2, 1]) {
		const result = renderSchemaType(
			schema,
			{ maxDepth, maxChars, maxNodes: 2_000 },
			root,
		);
		if (result !== "unknown" || maxDepth === 1) return result;
	}
	return "unknown";
}

/** Bounded result types for describe; recursive/unsupported schema parts stay unknown. */
export function resultTypeFromSchema(schema: unknown, maxChars = 700): string {
	return fittedSchemaType(schema, maxChars);
}
