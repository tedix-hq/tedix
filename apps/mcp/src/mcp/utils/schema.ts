/**
 * Schema Conversion Utilities
 *
 * Converts between JSON Schema format (stored in D1) and the schema shapes the
 * MCP SDK accepts at runtime.
 *
 * JSON Schema format (D1 storage):
 * { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
 *
 * ToolInputSchema format (intermediate, prompts only):
 * { query: { type: "string" }, limit: { type: "number", optional: true } }
 *
 * Input and output schemas skip Zod entirely: the raw D1 JSON Schema is wrapped
 * as a Standard Schema (input via `jsonSchemaToInputSchema`, output via the
 * SDK's `fromJsonSchema`), so `tools/list` advertises the stored schema verbatim.
 *
 * @module @tedix/mcp/utils/schema
 */
import { readWorkDetail } from "../work-read-detail";
import { readResponseFields } from "../field-selection";
import { readRequestedConnectorAccount } from "../connector-account";
import {
	fromJsonSchema,
	type JsonSchemaType,
	type CallToolResult,
	type StandardSchemaWithJSON,
} from "@modelcontextprotocol/server";
import { CfWorkerJsonSchemaValidator } from "@modelcontextprotocol/server/validators/cf-worker";
import type {
	ToolInputSchema,
	ToolJsonSchema,
} from "@tedix/api-contract/schemas/tools";
import {
	applyInputSchemaDefaults,
	normalizeToolInputSchema,
} from "@tedix/mcp-shared/schema-normalization";
import { isRecord } from "@tedix/api-contract/utils/is-record";

type JsonObject = Record<string, unknown>;
type JsonValidator = (input: unknown) => {
	valid: boolean;
	data?: unknown;
	errorMessage?: string;
};

const jsonSchemaValidator = new CfWorkerJsonSchemaValidator({
	draft: "2020-12",
	shortcircuit: false,
});
const compiledValidatorCache = new WeakMap<object, JsonValidator>();

const EMPTY_OBJECT_INPUT_SCHEMA: ToolJsonSchema = {
	type: "object",
	properties: {},
} as ToolJsonSchema;

/**
 * Convert JSON Schema to ToolInputSchema format
 *
 * JSON Schema format (what we store):
 * { type: "object", properties: { query: { type: "string" } }, required: ["query"] }
 *
 * ToolInputSchema format (what we need):
 * { query: { type: "string" }, limit: { type: "number", optional: true } }
 */
export function jsonSchemaToToolInputSchema(
	jsonSchema: unknown,
): ToolInputSchema | null {
	return normalizeToolInputSchema(jsonSchema) as ToolInputSchema | null;
}

/**
 * Top-level keys a schema declares, including keys declared by its
 * `anyOf`/`oneOf`/`allOf` branches (a `z.union` of objects declares none at the
 * root). Returns null when any branch permits extras.
 */
function declaredTopLevelKeys(schema: JsonObject): Set<string> | null {
	if (
		schema.additionalProperties === true ||
		isRecord(schema.additionalProperties)
	) {
		return null;
	}
	const keys = new Set(
		isRecord(schema.properties) ? Object.keys(schema.properties) : [],
	);
	for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
		const branches = schema[combinator];
		if (!Array.isArray(branches)) continue;
		for (const branch of branches) {
			if (!isRecord(branch)) continue;
			const branchKeys = declaredTopLevelKeys(branch as JsonObject);
			if (!branchKeys) return null;
			for (const key of branchKeys) keys.add(key);
		}
	}
	return keys;
}

/**
 * Preserve the retired `z.object` strip semantics: unknown top-level keys are
 * dropped unless the schema explicitly permits extras via `additionalProperties`.
 * Copy-on-write.
 */
function stripUnknownTopLevelKeys(
	args: Record<string, unknown>,
	schema: JsonObject,
): Record<string, unknown> {
	const declared = declaredTopLevelKeys(schema);
	if (!declared) return args;
	let out: Record<string, unknown> | null = null;
	for (const key of Object.keys(args)) {
		if (declared.has(key)) continue;
		out ??= { ...args };
		delete out[key];
	}
	return out ?? args;
}

/**
 * Input wrapper type: args are always object-shaped, so the SDK's
 * `registerTool` overload types the tool callback as
 * `(args: Record<string, unknown>, ctx)` instead of `(args: unknown, ctx)`.
 */
export type ToolInputStandardSchema = StandardSchemaWithJSON<
	Record<string, unknown>,
	Record<string, unknown>
>;

export interface ToolInputValidationOptions {
	workReadDetail?: boolean;
	toolId: string;
	/** Upstream-validated tool (transport "external" | "mcp"): validation failures
	 * warn + pass through instead of rejecting — the upstream is authoritative. */
	lenient: boolean;
	/** Pre-validation arg rewrite (external OpenAPI page-size enum correction).
	 * Runs before validation; its output is what the tool callback receives. */
	normalizeArgs?: (args: Record<string, unknown>) => Record<string, unknown>;
}

/**
 * Wrap a stored MCP inputSchema JSON Schema as the Standard Schema shape the SDK
 * `registerTool` API accepts. Advertises the raw D1 JSON Schema verbatim in
 * `tools/list`; `~standard.validate` merges property defaults, runs the optional
 * OpenAPI arg normalizer, strips unknown top-level keys (z.object parity), then
 * validates. never returns undefined — a null/non-object stored schema falls back
 * to an empty object schema so the SDK keeps the (args, ctx) callback arity.
 */
export function jsonSchemaToInputSchema(
	jsonSchema: ToolJsonSchema | null | undefined,
	options: ToolInputValidationOptions,
): ToolInputStandardSchema {
	const effectiveSchema = (
		isRecord(jsonSchema) &&
		(jsonSchema.type === "object" || isRecord(jsonSchema.properties))
			? jsonSchema
			: EMPTY_OBJECT_INPUT_SCHEMA
	) as JsonObject;

	const validate = (data: unknown) => {
		if (!isRecord(data)) {
			return {
				issues: [
					{ message: `arguments for "${options.toolId}" must be an object` },
				],
			};
		}
		let responseFields: string[] | undefined;
		let account: string | undefined;
		let workDetail: ReturnType<typeof readWorkDetail>;
		try {
			if (options.workReadDetail) workDetail = readWorkDetail(data.detail);
			responseFields = readResponseFields(data);
			account = readRequestedConnectorAccount(data);
		} catch (error) {
			return { issues: [{ message: (error as Error).message }] };
		}
		// Runtime arguments are not part of nested upstream schema branches.
		const { _fields, _tedixAccount, ...upstreamArgs } = data;
		if (options.workReadDetail) delete upstreamArgs.detail;
		let args = applyInputSchemaDefaults(upstreamArgs, effectiveSchema);
		if (options.normalizeArgs) args = options.normalizeArgs(args);
		args = stripUnknownTopLevelKeys(args, effectiveSchema);

		let check = compiledValidatorCache.get(effectiveSchema);
		if (!check) {
			check = jsonSchemaValidator.getValidator(
				effectiveSchema,
			) as JsonValidator;
			compiledValidatorCache.set(effectiveSchema, check);
		}
		const result = check(args);
		if (!result.valid) {
			if (options.lenient) {
				console.warn(
					`[toolInput] "${options.toolId}" args failed schema validation (lenient upstream pass-through)`,
					firstSchemaFailure(result.errorMessage),
				);
			} else {
				return {
					issues: [{ message: result.errorMessage ?? "validation failed" }],
				};
			}
		}
		return {
			value: {
				...args,
				...(workDetail === undefined ? {} : { detail: workDetail }),
				...(responseFields === undefined ? {} : { _fields: responseFields }),
				...(account === undefined ? {} : { _tedixAccount: account }),
			},
		};
	};

	return {
		"~standard": {
			version: 1,
			vendor: "tedix",
			jsonSchema: {
				input: () => effectiveSchema,
				output: () => effectiveSchema,
			},
			validate,
		},
	};
}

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

const MISMATCH_KEYWORDS: Array<[RegExp, string]> = [
	[/^Instance type /, "type"],
	[/^Instance does not have required property /, "required"],
	[/^Instance does not match any of /, "enum"],
	[/^Instance does not match any subschemas/, "anyOf"],
	[/^Instance does not match exactly one subschema/, "oneOf"],
	[/^Instance does not match every subschema/, "allOf"],
	[/^Instance does not match "(then|else)" schema/, "if"],
	[/^Instance matched "not" schema/, "not"],
	[/^Instance does not match /, "const"],
	[/^Instance does not have at least \d+ properties/, "minProperties"],
	[/but does not match dependant schema/, "dependentSchemas"],
	[/^Instance has "/, "dependentRequired"],
	[/does not match additional properties schema/, "additionalProperties"],
	[/does not match unevaluated properties schema/, "unevaluatedProperties"],
	[/^Property name /, "propertyNames"],
	[/^Property .* matches pattern /, "patternProperties"],
	[/^Property /, "properties"],
	[/^Array has too many items/, "maxItems"],
	[/^Array has too few items/, "minItems"],
	[/^Items did not match unevaluated items schema/, "unevaluatedItems"],
	[/^Items did not match additional items schema/, "additionalItems"],
	[/^Items did not match schema/, "items"],
	[/^Array .*contain/, "contains"],
	[/^Duplicate items/, "uniqueItems"],
	[/ is less than /, "minimum"],
	[/ is greater than /, "maximum"],
	[/ is not a multiple of /, "multipleOf"],
	[/^String is too short/, "minLength"],
	[/^String is too long/, "maxLength"],
	[/^String does not match pattern/, "pattern"],
	[/^String does not match format/, "format"],
	[/^A subschema had errors/, "$ref"],
	[/^False boolean schema/, "false"],
];

/**
 * The validator lists a failure parent-first ("#: Property "items" does not
 * match schema; #/items/0: ...; #/items/0/count: Instance type ..."). Follow
 * the first chain to its deepest entry, then keep only its pointer and
 * keyword: messages can quote instance values.
 */
function firstSchemaFailure(errorMessage: string | undefined): {
	path: string;
	keyword: string;
} {
	const entries = (errorMessage ?? "")
		.split(/; (?=#)/)
		.map((entry) => {
			const at = entry.indexOf(": ");
			return at < 0
				? { path: entry, message: "" }
				: { path: entry.slice(0, at), message: entry.slice(at + 2) };
		})
		.filter((entry) => entry.path.startsWith("#"));
	let failure = entries[0];
	let parent: typeof failure;
	for (const entry of entries.slice(1)) {
		if (!failure || !entry.path.startsWith(failure.path)) break;
		parent = failure;
		failure = entry;
	}
	if (!failure) return { path: "#", keyword: "unknown" };
	const keywordOf = (message: string) =>
		MISMATCH_KEYWORDS.find(([pattern]) => pattern.test(message))?.[1] ??
		"unknown";
	const keyword = keywordOf(failure.message);
	// `additionalProperties: false` fails as a `false` schema on the extra
	// field; its parent names the keyword that rejected it.
	return {
		path: failure.path,
		keyword:
			keyword === "false" && parent ? keywordOf(parent.message) : keyword,
	};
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
	const dropped = Object.keys(structuredContent).filter(
		(key) => !Object.hasOwn(properties, key),
	);
	if (dropped.length === 0) return { structuredContent, dropped };
	return {
		structuredContent: Object.fromEntries(
			Object.entries(structuredContent).filter(([key]) =>
				Object.hasOwn(properties, key),
			),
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
