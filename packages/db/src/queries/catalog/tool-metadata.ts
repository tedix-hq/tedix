import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { ToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	EMPTY_TOOL_INPUT_SCHEMA,
	type ToolExecutionTaskSupport,
	type ToolIcon,
	ToolIconSchema,
	type ToolInputJsonSchema,
	ToolInputJsonSchemaSchema,
	type ToolJsonSchema,
	ToolJsonSchemaSchema,
} from "@tedix/api-contract/schemas/tools";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { toJsonRecord } from "../../utils/json";

export function normalizeMcpInputSchema(schema: unknown): ToolInputJsonSchema {
	const parsed = ToolInputJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : EMPTY_TOOL_INPUT_SCHEMA;
}

export function normalizeMcpOutputSchema(
	schema: unknown,
): ToolJsonSchema | null {
	if (schema == null) return null;
	const parsed = ToolJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : null;
}

const EXTERNAL_TOOL_OUTPUT_SCHEMA = ToolJsonSchemaSchema.parse({
	type: "object",
	properties: {},
	additionalProperties: true,
});
const MCP_READ_ONLY_TOOL_OUTPUT_SCHEMA = ToolJsonSchemaSchema.parse({
	type: "object",
	properties: {},
	additionalProperties: true,
});

export function mcpToolOutputSchema(
	outputSchema: unknown,
	annotations: ToolAnnotations | null,
): ToolJsonSchema | null {
	return (
		normalizeMcpOutputSchema(outputSchema) ??
		(annotations?.readOnlyHint === true
			? MCP_READ_ONLY_TOOL_OUTPUT_SCHEMA
			: null)
	);
}

function externalToolMethod(config: unknown): string | null {
	if (!isRecord(config)) return null;
	if (config.transport !== "external") return null;
	return typeof config.method === "string"
		? config.method.toUpperCase()
		: "GET";
}

export function inferExternalToolOutputSchema(
	config: unknown,
): ToolJsonSchema | null {
	return externalToolMethod(config) ? EXTERNAL_TOOL_OUTPUT_SCHEMA : null;
}

export function inferExternalToolAnnotations(
	config: unknown,
): ToolAnnotations | null {
	const method = externalToolMethod(config);
	if (!method) return null;
	return {
		readOnlyHint: method === "GET",
		destructiveHint: method === "DELETE",
		idempotentHint: ["GET", "PUT", "DELETE"].includes(method),
		openWorldHint: true,
	};
}

export function titleFromToolName(toolName: string): string {
	return toolName.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

export function normalizeToolTitle(title: unknown): string | null {
	return typeof title === "string" && title.length > 0 ? title : null;
}

export function normalizeToolIcons(icons: unknown): ToolIcon[] | null {
	if (!Array.isArray(icons)) return null;

	const validIcons: ToolIcon[] = [];
	for (const icon of icons) {
		const parsed = ToolIconSchema.safeParse(icon);
		if (parsed.success) validIcons.push(parsed.data);
	}
	return validIcons.length > 0 ? validIcons : null;
}

const TOOL_ANNOTATION_HINT_KEYS = [
	"readOnlyHint",
	"destructiveHint",
	"idempotentHint",
	"openWorldHint",
] as const;

/**
 * `_meta` key that keeps upstream annotation keys the MCP `ToolAnnotations`
 * shape does not define (`cost`, `progressHint`, `x-openai-*`, ...). Stored
 * annotations must match `ToolAnnotationsSchema` exactly: the catalog read
 * path validates against it, and one foreign key makes the whole entry
 * unreadable.
 */
export const UPSTREAM_TOOL_ANNOTATIONS_META_KEY = "tedix/upstreamAnnotations";

export interface SplitToolAnnotationsResult {
	/** `title` (string) and the four boolean hints; null when none remain. */
	annotations: ToolAnnotations | null;
	/** Every other key, or a known key with the wrong type; null when none. */
	extras: Record<string, JsonValue> | null;
}

export function splitToolAnnotations(
	annotations: unknown,
): SplitToolAnnotationsResult {
	if (!isRecord(annotations)) return { annotations: null, extras: null };
	const kept: ToolAnnotations = {};
	const extras: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(annotations)) {
		if (value === undefined) continue;
		if (key === "title" && typeof value === "string") {
			kept.title = value;
		} else if (
			(TOOL_ANNOTATION_HINT_KEYS as readonly string[]).includes(key) &&
			typeof value === "boolean"
		) {
			kept[key as (typeof TOOL_ANNOTATION_HINT_KEYS)[number]] = value;
		} else {
			extras[key] = value;
		}
	}
	return {
		annotations: Object.keys(kept).length > 0 ? kept : null,
		extras: Object.keys(extras).length > 0 ? toJsonRecord(extras) : null,
	};
}

export function normalizeToolAnnotations(
	annotations: unknown,
): ToolAnnotations | null {
	return splitToolAnnotations(annotations).annotations;
}

/**
 * Fold upstream annotation keys that `ToolAnnotations` does not define into
 * the tool's `_meta`, so sanitizing annotations loses nothing.
 */
export function withUpstreamAnnotationsMeta(
	meta: Record<string, JsonValue> | null,
	extras: Record<string, JsonValue> | null,
): Record<string, JsonValue> | null {
	if (!extras) return meta;
	return { ...(meta ?? {}), [UPSTREAM_TOOL_ANNOTATIONS_META_KEY]: extras };
}

export function normalizeToolMeta(
	meta: unknown,
): Record<string, JsonValue> | null {
	return isRecord(meta) ? toJsonRecord(meta) : null;
}

export function normalizeExecutionTaskSupport(
	execution: unknown,
): ToolExecutionTaskSupport | null {
	if (!isRecord(execution)) return null;
	const taskSupport = execution.taskSupport;
	if (
		taskSupport === "forbidden" ||
		taskSupport === "optional" ||
		taskSupport === "required"
	) {
		return taskSupport;
	}
	return null;
}

export interface ToolMetadataSnapshot {
	title: string | null;
	icons: ToolIcon[] | null;
	executionTaskSupport: ToolExecutionTaskSupport | null;
	annotations: ToolAnnotations | null;
	meta: Record<string, JsonValue> | null;
}
