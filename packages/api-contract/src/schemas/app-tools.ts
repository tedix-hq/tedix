/**
 * App tool schemas for apps/mcp: tool rows, pending upstream tool reviews,
 * and app-with-tools and domain lookup responses.
 */

import * as z from "zod";
import {
	CatalogMcpPromptSchema,
	CatalogMcpResourceSchema,
	CatalogMcpResourceTemplateSchema,
} from "@tedix/api-contract/schemas/catalog-mcp-surface";
import {
	AppSchema,
	AppVisibilitySchema,
} from "@tedix/api-contract/schemas/app";
import { JsonValueSchema } from "./common";
import { AppToolCspDomainSchema } from "./config";
import {
	TOOL_EXECUTION_TASK_SUPPORT_VALUES,
	TOOL_SCHEMA_DIALECT_VALUES,
	TOOL_SCHEMA_SOURCE_VALUES,
	ToolIconSchema,
	ToolInputJsonSchemaSchema,
	ToolJsonSchemaSchema,
} from "./tools";
import {
	TOOL_WRITE_CAPABILITY_VALUES,
	ToolActionTypeSchema,
	ToolAnnotationsSchema,
	ToolInvocationStatusSchema,
	ToolMetaSchema,
} from "@tedix/api-contract/schemas/tool-policy-metadata";

/**
 * Tool response schema for getBySlugWithTools / getByIdWithTools
 */
export const AppToolSchema = z.object({
	id: z.string(),
	toolId: z.string(),
	toolTypeId: z.string().min(1),
	title: z.string(),
	description: z.string().nullable(),
	inputSchema: ToolInputJsonSchemaSchema,
	/** Read-only stored schema length retained by schema-free contract projections. */
	inputSchemaChars: z.number().int().nonnegative().optional(),
	outputSchema: ToolJsonSchemaSchema.nullable(),
	adapterScope: z.string().nullable(),
	resultStrategy: z.string().nullable(),
	outputTemplate: z.string().nullable(),
	widgetKey: z.string().nullable(),
	widgetRoute: z.string().nullable(),
	widgetAccessible: z.boolean().nullable(),
	authRequired: z.boolean().default(false),
	visibility: z.string().nullable(),
	/**
	 * DERIVED, read-only. Ignored on write.
	 */
	requiredScopes: z
		.array(z.string())
		.optional()
		.describe(
			"MCP capability scopes a caller must hold to invoke this tool, resolved by the same function the MCP edge enforces with. Absent on write paths and on responses that do not carry the app's mcpConfig, because the answer depends on it — an empty array means the tool requires no scope, which is not the same as unknown. A disabled tool reports the scope it would require if enabled, since the edge serves only enabled tools.",
		),
	scopeMappingMissing: z
		.literal(true)
		.optional()
		.describe(
			"Derived read-only marker that the MCP capability resolver has no mapping for this tool. requiredScopes is absent in this state; it is never reported as an empty grant, and MCP dispatch remains fail-closed.",
		),
	icons: z.array(ToolIconSchema).nullable(),
	// `.catch(null)` on the D1-sourced enums below is load-bearing, not defensive
	// habit. These columns are free text in SQLite, so any writer — a scan, a
	// migration, a hand edit — can leave a value this enum does not know. On a
	// READ path a strict enum turns that single unknown string into a 500 for the
	// entire app, and the blast radius is not local: apps/mcp resolves every
	// aggregate app through getBySlugWithTools, one failed resolve marks the whole
	// aggregate surface `degraded`, and a degraded surface is never written to L1,
	// L2 or L3/R2. The cache then stays permanently cold.
	//
	// Degrading one unknown field to null keeps the tool, the app and the surface
	// usable. Writers still validate strictly; this is the read path being
	// forgiving about data it did not write.
	executionTaskSupport: z
		.enum(TOOL_EXECUTION_TASK_SUPPORT_VALUES)
		.nullable()
		.catch(null),
	annotations: ToolAnnotationsSchema.nullable(),
	/**
	 * DECLARED write capability. `null` means UNDECLARED, NOT read-only —
	 * apps/mcp folds this onto the wire annotations so the gates that classify a
	 * tool (Kernel write planner, destructive-approval gate, Code Mode) see the
	 * declaration. `.catch(null)` for the same read-path reason as the enums
	 * above: an unknown value degrades this tool to UNDECLARED (gated), never
	 * 500s the whole app resolve.
	 */
	writeCapability: z
		.enum(TOOL_WRITE_CAPABILITY_VALUES)
		.nullable()
		.catch(null)
		.optional()
		.describe(
			"Absent or null means UNDECLARED — nobody has stated what this tool does — which every gate treats as write-capable. It is NOT a synonym for read-only, and absent is also how code-built tools that carry explicit annotations arrive.",
		),
	actionType: ToolActionTypeSchema.nullable()
		.catch(null)
		.optional()
		.describe(
			"Declared action type, for example comment_on_issue. An organization admin can let a declared type run without asking; absent or null keeps the normal approval.",
		),
	/** Declared sensitive source; a read through it latches the run. */
	sensitiveData: z.boolean().catch(false).optional(),
	/** Declared public egress on an internal-transport tool; refused while the run is latched. */
	publicEgress: z.boolean().catch(false).optional(),
	meta: ToolMetaSchema.nullable(),
	invocationStatus: ToolInvocationStatusSchema.nullable(),
	fileParams: z.array(z.string()).nullable(),
	widgetDescription: z.string().nullable(),
	widgetPrefersBorder: z.boolean().nullable(),
	widgetDomain: z.string().nullable(),
	config: z.record(z.string(), JsonValueSchema).nullable(),
	schemaDialect: z.enum(TOOL_SCHEMA_DIALECT_VALUES).nullable().catch(null),
	schemaSource: z.enum(TOOL_SCHEMA_SOURCE_VALUES).nullable().catch(null),
	schemaSourceRef: z.string().nullable(),
	schemaSourceHash: z.string().nullable(),
	schemaSyncedAt: z.string().nullable(),
	sortOrder: z.number().nullable(),
	enabled: z.boolean().nullable(),
	reviewState: z.enum(["live", "pending"]).optional(),
	hasPendingDefinition: z.boolean().optional(),
	createdAt: z.string().nullable(),
	updatedAt: z.string().nullable(),
	toolCspDomains: z.array(AppToolCspDomainSchema).optional(),
});
export type AppTool = z.infer<typeof AppToolSchema>;

/** One side of a held upstream tool change, as the owner reviews it. */
export const AppToolReviewSnapshotSchema = z.object({
	description: z.string().nullable(),
	inputSchema: z.record(z.string(), JsonValueSchema).nullable(),
});

/**
 * A tool change from an upstream server that waits for an owner's approval.
 * `before` is null for a new tool; a changed tool keeps `before` live until
 * the change is approved.
 */
export const AppToolPendingReviewSchema = z.object({
	rowId: z.string(),
	toolId: z.string(),
	source: z.enum(["upstream_mcp", "openapi"]),
	before: AppToolReviewSnapshotSchema.nullable(),
	after: AppToolReviewSnapshotSchema,
});

export const AppScanFailureSchema = z.enum([
	"sign-in needed",
	"unreachable",
	"invalid answer",
	"timed out",
	"internal",
]);
export type AppScanFailure = z.infer<typeof AppScanFailureSchema>;

export const AppToolPendingReviewsSchema = z.object({
	scanFailure: AppScanFailureSchema.optional(),
	/** The open approval card for these changes; null when none was created. */
	approvalId: z.string().nullable(),
	reviews: z.array(AppToolPendingReviewSchema),
	/** More changes are held than `reviews` carries; the approval lists all. */
	hasMore: z.boolean(),
});

export const AppCatalogMcpMetadataSchema = z.object({
	id: z.string(),
	slug: z.string().nullable(),
	mcpEndpointNormalized: z.string().nullable(),
	baseUrl: z.string().nullable(),
	scanConnectionId: z.string().nullable(),
	scanConnectionHeader: z.string().nullable(),
	scanConnectionTemplate: z.string().nullable(),
	authTypes: z.array(z.string()).nullable().optional(),
});

/**
 * App with tools response (includes full app data + tools array)
 */
export const AppWithToolsSchema = z.object({
	app: AppSchema.nullable(),
	tools: z.array(AppToolSchema),
	/** Same-organization app where this OpenAPI install's tools are reviewed. */
	openApiToolSourceAppId: z.uuid().optional(),
	cmsSite: z
		.string()
		.nullable()
		.optional()
		.describe("Slug of the CMS site this app authors; null for other apps."),
	organizationSlug: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Slug of the organization that owns this app; null when the app mounts no other app.",
		),
	catalogMcp: AppCatalogMcpMetadataSchema.nullable().optional(),
	catalogResources: z.array(CatalogMcpResourceSchema).optional(),
	catalogResourceTemplates: z
		.array(CatalogMcpResourceTemplateSchema)
		.optional(),
	catalogPrompts: z.array(CatalogMcpPromptSchema).optional(),
});
export type AppWithTools = z.infer<typeof AppWithToolsSchema>;

/** Fresh mount ownership and enabled row identities, without tool schemas. */
export const AppPolicyMountMetadataSchema = z.object({
	app: AppSchema.pick({
		id: true,
		slug: true,
		organizationId: true,
		metadata: true,
	}).nullable(),
	tools: z.array(AppToolSchema.pick({ id: true, toolId: true })),
});

/**
 * Domain lookup response
 */
export const AppByDomainSchema = z.object({
	app: z
		.object({
			id: z.string(),
			organizationId: z.string(),
			name: z.string(),
			visibility: AppVisibilitySchema,
			slug: z.string(),
			domain: z.string().nullable(),
		})
		.nullable(),
});
