/**
 * MCP Tool Configuration Types
 *
 * Types for the unified multi-tenant MCP engine where apps configure
 * MCP tools dynamically via D1 database.
 */

import * as z from "zod";
import { type JsonValue, JsonValueSchema } from "./common";

/** Native compositions receive their reader from the authenticated request. */
export const NativeProjectionTransportConfigSchema = z
	.object({
		transport: z.literal("projection"),
		endpoint: z.enum(["hooks/readTurnContext", "hooks/readWorkBoundary"]),
		_aggregateNamespace: z.literal("home"),
		_multiOrgOrganizationId: z.string().optional(),
	})
	.strict();
export type NativeProjectionTransportConfig = z.infer<
	typeof NativeProjectionTransportConfigSchema
>;
export type NativeProjectionTransportCallback = (
	config: NativeProjectionTransportConfig,
	input: Record<string, unknown>,
) => Promise<unknown>;

/** Closed, server-configured discovery operations; these never evaluate code. */
export const CatalogueTransportConfigSchema = z
	.object({
		transport: z.literal("catalog"),
		endpoint: z.enum(["catalog/search", "catalog/describe"]),
		nativeDirect: z.literal(true).optional(),
		// Aggregation provenance is supplied by the server, never tool arguments.
		_aggregateNamespace: z.string().optional(),
		_aggregateTediId: z.string().optional(),
		_aggregateTediOrgId: z.string().optional(),
		_aggregateTediRemoteName: z.string().optional(),
		_aggregateTediSlug: z.string().optional(),
		_sourceAppId: z.string().optional(),
		_sourceAppSlug: z.string().optional(),
		_sourceAppLogoUrl: z.string().nullable().optional(),
		_sourceAuthRequired: z.boolean().optional(),
		_sourceVisibility: z.string().optional(),
		_multiOrgOrganizationId: z.string().optional(),
	})
	.strict();
export type CatalogueTransportConfig = z.infer<
	typeof CatalogueTransportConfigSchema
>;
export const CatalogueSearchInputSchema = z
	.object({
		query: z.string().optional(),
		namespace: z.string().optional(),
		limit: z.number().int().min(1).max(100).optional(),
		offset: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
		includeParameters: z.boolean().optional(),
		includeOutputSchema: z.boolean().optional(),
		includeMetadata: z.boolean().optional(),
		detail: z.enum(["compact", "full"]).optional(),
	})
	.strict();
export const CatalogueDescribeInputSchema = z
	.object({
		callable: z
			.string()
			.regex(/^[A-Za-z_][A-Za-z0-9_]*\.[A-Za-z_][A-Za-z0-9_]*$/),
		detail: z.enum(["compact", "full"]).optional(),
		includeOutputSchema: z.boolean().optional(),
	})
	.strict();
export const CatalogueSearchInputJsonSchema = z.toJSONSchema(
	CatalogueSearchInputSchema,
);
export const CatalogueDescribeInputJsonSchema = z.toJSONSchema(
	CatalogueDescribeInputSchema,
);
export type CatalogueTransportCallback = (
	config: CatalogueTransportConfig,
	input:
		| z.infer<typeof CatalogueSearchInputSchema>
		| z.infer<typeof CatalogueDescribeInputSchema>,
) => Promise<unknown>;

export const EMPTY_TOOL_INPUT_SCHEMA = {
	type: "object",
	properties: {},
	additionalProperties: false,
} as const;

const JSON_SCHEMA_TYPE_VALUES = [
	"array",
	"boolean",
	"integer",
	"null",
	"number",
	"object",
	"string",
] as const;

const JsonSchemaTypeSchema = z.union([
	z.enum(JSON_SCHEMA_TYPE_VALUES),
	z.array(z.enum(JSON_SCHEMA_TYPE_VALUES)).min(1),
]);

/**
 * MCP JSON Schema object.
 *
 * Inputs use `ToolInputJsonSchemaSchema` below because MCP tool arguments are a
 * named-parameter object. Outputs intentionally use the broader schema here:
 * MCP structuredContent can be any JSON value, including arrays and scalars.
 */
export const ToolJsonSchemaSchema = z
	.object({
		type: JsonSchemaTypeSchema.optional(),
		properties: z.record(z.string(), JsonValueSchema).optional(),
		required: z.array(z.string().min(1)).optional(),
		items: JsonValueSchema.optional(),
		additionalProperties: z.union([z.boolean(), JsonValueSchema]).optional(),
	})
	.catchall(JsonValueSchema);

export type ToolJsonSchema = z.infer<typeof ToolJsonSchemaSchema>;

export const ToolInputJsonSchemaSchema = ToolJsonSchemaSchema.refine(
	(schema) => schema.type === "object" || schema.properties !== undefined,
	{
		message: "MCP tool inputSchema must be a root object JSON Schema.",
	},
).transform((schema) => ({
	...schema,
	type: "object" as const,
	properties: schema.properties ?? {},
}));

export type ToolInputJsonSchema = z.infer<typeof ToolInputJsonSchemaSchema>;

// =============================================================================
// NORMALIZED TOOL SCHEMA FIELD DEFINITION
// =============================================================================

/**
 * Primitive types supported in tool input schemas
 */
export type ToolSchemaFieldType =
	| "string"
	| "number"
	| "boolean"
	| "array"
	| "object";

/**
 * Normalized field definition derived from MCP JSON Schema at runtime.
 */
export interface ToolSchemaField {
	/** Field type */
	type: ToolSchemaFieldType;

	/** Whether the field is optional (default: false = required) */
	optional?: boolean;

	/** Default value when not provided */
	default?: unknown;

	/** Human-readable description for MCP tool documentation */
	description?: string;

	/** Enum values (for string type with fixed options) */
	enum?: string[];

	/** Minimum value (for number) or min length (for string/array) */
	min?: number;

	/** Maximum value (for number) or max length (for string/array) */
	max?: number;

	/** Array item schema (required when type is 'array') */
	items?: ToolSchemaField;

	/** Object properties (required when type is 'object') */
	properties?: Record<string, ToolSchemaField>;

	/**
	 * Pattern for string validation (regex)
	 * E.g., "^[A-Z]{2}$" for country codes
	 */
	pattern?: string;

	/**
	 * Format hint for string fields
	 * Used for UI rendering and validation
	 */
	format?: "email" | "url" | "date" | "datetime" | "uuid" | "currency";
}

/**
 * Complete input schema for a tool
 * Maps parameter names to their field definitions
 */
export interface ToolInputSchema {
	[key: string]: ToolSchemaField;
}

export const ToolIconSchema = z.object({
	src: z.string().min(1),
	mimeType: z.string().optional(),
	sizes: z.array(z.string().min(1)).optional(),
	theme: z.enum(["light", "dark"]).optional(),
});
export type ToolIcon = z.infer<typeof ToolIconSchema>;

/**
 * Stored upstream/catalog execution.taskSupport values. Tedix does not
 * advertise these as runtime MCP Tasks support.
 */
export const TOOL_EXECUTION_TASK_SUPPORT_VALUES = [
	"forbidden",
	"optional",
	"required",
] as const;
export type ToolExecutionTaskSupport =
	(typeof TOOL_EXECUTION_TASK_SUPPORT_VALUES)[number];

/**
 * Tool visibility sent to MCP clients as `openai/visibility`. Egress checks
 * compare it to exactly "public", so a near-miss such as "Public" must be
 * rejected on write.
 */
export const TOOL_VISIBILITY_VALUES = ["public", "private"] as const;
export type ToolVisibility = (typeof TOOL_VISIBILITY_VALUES)[number];

/**
 * Tool schema storage dialect. All app_tools schemas are MCP JSON Schema.
 */
export const TOOL_SCHEMA_DIALECT_VALUES = ["json-schema-2020-12"] as const;
export type ToolSchemaDialect = (typeof TOOL_SCHEMA_DIALECT_VALUES)[number];

/**
 * System that generated or owns the stored tool schemas.
 */
export const TOOL_SCHEMA_SOURCE_VALUES = [
	"orpc",
	"openapi",
	"google-discovery",
	"mcp",
	"manual",
] as const;
export type ToolSchemaSource = (typeof TOOL_SCHEMA_SOURCE_VALUES)[number];
