import {
	fromJsonSchema,
	type CallToolResult,
	type JsonSchemaType,
	type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import type { ToolJsonSchema } from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	compiledValidatorCache,
	firstSchemaFailure,
	jsonSchemaValidator,
	type JsonValidator,
} from "./schema-validation";

/**
 * Wrap a stored MCP outputSchema JSON Schema as the Standard Schema shape the
 * SDK `registerTool` API accepts. `fromJsonSchema` advertises the raw D1 JSON
 * Schema verbatim in `tools/list` and validates structuredContent against it —
 * no lossy Zod round trip.
 *
 * MCP structuredContent can be any JSON value, but the registration surface
 * targets root-object output schemas. The transport advertises non-object
 * output schemas for clients using MCP 2026-07-28.
 */
export function jsonSchemaToOutputSchema(
	jsonSchema: ToolJsonSchema | null | undefined,
): StandardSchemaWithJSON | undefined {
	const schema = nativeWireOutputSchema(jsonSchema, false);
	return schema
		? fromJsonSchema(schema as JsonSchemaType, jsonSchemaValidator)
		: undefined;
}

/** Keep transport evidence outside strict native resource payloads. */
export function projectNativeOutputEvidence(
	result: CallToolResult,
	outputSchema: ToolJsonSchema | null | undefined,
): CallToolResult {
	if (!outputSchema || !isRecord(result.structuredContent)) return result;
	const structuredContent = { ...result.structuredContent };
	const evidence: Record<string, unknown> = {};
	for (const key of ["actionReceipt", "completionEvidence"]) {
		if (
			Object.hasOwn(structuredContent, key) &&
			!Object.hasOwn(outputSchema.properties ?? {}, key)
		) {
			evidence[key] = structuredContent[key];
			delete structuredContent[key];
		}
	}
	if (Object.keys(evidence).length === 0) return result;
	// Composed schemas can declare evidence fields outside root properties.
	if (
		outputSchema["x-tedix-provenance"] !== "inferred" &&
		!getOutputValidator(outputSchema)(structuredContent).valid
	)
		return result;
	return {
		...result,
		structuredContent,
		_meta: { ...result._meta, ...evidence },
	};
}

/**
 * The SDK validates every non-error result as completed output. A task handle
 * the gateway created for a caller that negotiated Tasks is not that output:
 * like the input_required marker, flag it so the SDK skips validation; the
 * tools/call result transform replaces it with the `resultType: "task"` envelope.
 */
export function deferTaskHandleOutputValidation<T>(
	result: T,
	tasksNegotiated: boolean,
): T {
	if (!tasksNegotiated || !isRecord(result) || result.isError === true)
		return result;
	const marker = isRecord(result._meta)
		? result._meta["tedix/genericTask"]
		: undefined;
	if (!isRecord(marker) || typeof marker.taskId !== "string") return result;
	return { ...result, isError: true };
}

function hasObjectRoot(jsonSchema: ToolJsonSchema): boolean {
	return jsonSchema.type === "object" || isRecord(jsonSchema.properties);
}

export function nativeWireOutputSchema(
	schema: ToolJsonSchema | null | undefined,
	modern: boolean,
): ToolJsonSchema | undefined {
	if (!schema || schema["x-tedix-provenance"] === "inferred") return undefined;
	return modern || hasObjectRoot(schema) ? schema : undefined;
}

function getOutputValidator(jsonSchema: ToolJsonSchema): JsonValidator {
	let validate = compiledValidatorCache.get(jsonSchema);
	if (!validate) {
		validate = jsonSchemaValidator.getValidator(
			jsonSchema as JsonSchemaType,
		) as JsonValidator;
		compiledValidatorCache.set(jsonSchema, validate);
	}
	return validate;
}

/** Match the schema advertised to native MCP clients, including non-object roots. */
export function selectNativeStructuredContent(
	jsonSchema: ToolJsonSchema | null | undefined,
	full: unknown,
	selected: unknown,
	modern: boolean,
): { full: unknown; selected: unknown } {
	const schema = nativeWireOutputSchema(jsonSchema, modern);
	if (!schema) return { full, selected };
	const validate = getOutputValidator(schema);
	if (!hasObjectRoot(schema) && isRecord(full) && !validate(full).valid) {
		// Dotted paths use the gateway's internal { data } shape. The wire
		// schema describes the value inside it.
		full = full.data;
		selected = isRecord(selected) ? selected.data : undefined;
	}
	return {
		full,
		selected:
			selected === full || (selected !== undefined && validate(selected).valid)
				? selected
				: full,
	};
}

export class ToolOutputSchemaMismatchError extends Error {
	constructor(
		message: string,
		/** JSON pointer of the first failing value and the keyword it broke; never the value. */
		readonly failure: { path: string; keyword: string },
	) {
		super(message);
	}
}

/**
 * A stored upstream MCP output schema is a snapshot of the server's contract.
 * When its closed root predates a field the server now returns, drop the
 * undeclared top-level fields so callers still get the result in the shape
 * they were advertised. The dropped names say the snapshot needs a refresh.
 */
export function withoutUndeclaredUpstreamFields(
	jsonSchema: ToolJsonSchema | null | undefined,
	structuredContent: unknown,
): { structuredContent: unknown; dropped: string[] } {
	const properties = jsonSchema?.properties;
	if (
		jsonSchema?.additionalProperties !== false ||
		!isRecord(properties) ||
		jsonSchema.patternProperties !== undefined ||
		!isRecord(structuredContent)
	)
		return { structuredContent, dropped: [] };
	const keys = Object.keys(structuredContent);
	const dropped: string[] = [];
	// Compact the local key list without copying the result on a schema match.
	let kept = 0;
	for (const key of keys) {
		if (Object.hasOwn(properties, key)) keys[kept++] = key;
		else dropped.push(key);
	}
	if (!dropped.length) return { structuredContent, dropped };
	keys.length = kept;
	return {
		structuredContent: Object.fromEntries(
			keys.map((key) => [key, structuredContent[key]]),
		),
		dropped,
	};
}

/**
 * A first-party oRPC tool's stored output schema is generated from the API
 * contract, and every nested `z.object` becomes a closed JSON object. When the
 * API deploys an additive field before the stored schema is resynced, drop the
 * fields the advertised schema does not declare, at any depth, so the caller
 * gets the shape it was advertised. Declared fields are left for validation.
 * Returns the JSON pointers of dropped fields.
 */
export function withoutUndeclaredContractFields(
	jsonSchema: ToolJsonSchema | null | undefined,
	value: unknown,
): { value: unknown; dropped: string[] } {
	const dropped: string[] = [];
	const defs = isRecord(jsonSchema?.$defs) ? jsonSchema.$defs : {};
	// zod emits local `#/$defs/<name>` refs for shared and recursive schemas.
	const resolve = (schema: unknown, depth = 0): unknown => {
		if (!isRecord(schema) || typeof schema.$ref !== "string" || depth > 8)
			return schema;
		const name = /^#\/\$defs\/([^/~]+)$/.exec(schema.$ref)?.[1];
		return resolve(name === undefined ? undefined : defs[name], depth + 1);
	};
	const project = (
		rawSchema: unknown,
		node: unknown,
		path: string,
	): unknown => {
		const schema = resolve(rawSchema);
		if (!isRecord(schema)) return node;
		for (const keyword of ["anyOf", "oneOf"] as const) {
			const alternatives = schema[keyword];
			if (!Array.isArray(alternatives)) continue;
			// Follow the one alternative of the node's shape (a nullable object
			// is anyOf [object, null]); leave ambiguous unions untouched.
			const kind = Array.isArray(node)
				? "array"
				: isRecord(node)
					? "object"
					: undefined;
			if (!kind) return node;
			const candidates = alternatives.filter((alternative) => {
				const resolved = resolve(alternative);
				return (
					isRecord(resolved) &&
					(resolved.type === kind ||
						(kind === "object" && isRecord(resolved.properties)) ||
						(kind === "array" && resolved.items !== undefined))
				);
			});
			return candidates.length === 1
				? project(candidates[0], node, path)
				: node;
		}
		if (Array.isArray(node))
			return schema.items !== undefined
				? node.map((item, index) =>
						project(schema.items, item, `${path}/${index}`),
					)
				: node;
		if (!isRecord(node)) return node;
		const properties = isRecord(schema.properties) ? schema.properties : {};
		const closed =
			schema.additionalProperties === false &&
			schema.patternProperties === undefined;
		const additional = isRecord(schema.additionalProperties)
			? schema.additionalProperties
			: undefined;
		const projected: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(node)) {
			const childPath = `${path}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`;
			if (Object.hasOwn(properties, key))
				projected[key] = project(properties[key], child, childPath);
			else if (closed) dropped.push(childPath);
			else
				projected[key] = additional
					? project(additional, child, childPath)
					: child;
		}
		return projected;
	};
	const projected = project(jsonSchema, value, "#");
	return dropped.length > 0
		? { value: projected, dropped }
		: { value, dropped };
}

/**
 * Validate the full gateway result against the stored outputSchema.
 * Runs for every output schema, including non-object roots that never reach
 * SDK registration.
 *
 * `ToolHandler.buildStructuredContent` wraps a non-object upstream payload as
 * `{ data }`. An upstream MCP server may still declare a non-object root
 * (GitHub's `list_commits` declares `type: ["null", "array"]`); that root
 * describes the wrapped value, so validate `data` against it rather than
 * rejecting the envelope the transport itself produced.
 */
export function validateStructuredContentAgainstOutputSchema(
	jsonSchema: ToolJsonSchema | null | undefined,
	structuredContent: unknown,
	toolId: string,
): void {
	if (!jsonSchema || jsonSchema["x-tedix-provenance"] === "inferred") return;
	const validate = getOutputValidator(jsonSchema);
	const result = validate(structuredContent);
	if (result.valid) return;
	// A root that is not an object (or a composed root such as oneOf) may
	// describe the wrapped value; accept the envelope when its `data` matches.
	if (
		!hasObjectRoot(jsonSchema) &&
		isRecord(structuredContent) &&
		"data" in structuredContent &&
		validate(structuredContent.data).valid
	)
		return;
	throw new ToolOutputSchemaMismatchError(
		`Tool "${toolId}" returned a response that does not match its advertised output schema.`,
		firstSchemaFailure(result.errorMessage),
	);
}
