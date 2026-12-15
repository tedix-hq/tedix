import { CategorySchema } from "@tedix/api-contract/schemas/catalog";
import { JsonValueSchema } from "@tedix/api-contract/schemas/common";
import { ToolAnnotationsSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import {
	TOOL_EXECUTION_TASK_SUPPORT_VALUES,
	ToolIconSchema,
	ToolInputJsonSchemaSchema,
	ToolJsonSchemaSchema,
} from "@tedix/api-contract/schemas/tools";
import * as z from "zod";

// ============================================================
// Create from MCP Endpoint Schemas
// ============================================================

export const CreateFromEndpointInputSchema = z
	.object({
		name: z
			.string()
			.optional()
			.describe("Listing name, required when importing definitions"),
		description: z
			.string()
			.optional()
			.describe("Override the server-reported description"),
		category: CategorySchema.optional().describe("App category"),
		developer: z.string().optional().describe("Developer/company name"),
		website: z.string().url().optional().describe("Developer website URL"),
		logoUrl: z.string().url().optional().describe("Logo URL"),
		authType: z
			.enum(["OAUTH", "NONE", "API_KEY"])
			.optional()
			.default("NONE")
			.describe("Auth type required by this MCP server"),
		mcpEndpointUrl: z
			.url()
			.optional()
			.describe("The MCP server endpoint URL to scan"),
		authHeaders: z
			.record(z.string(), z.string())
			.optional()
			.describe(
				"Auth headers to send when scanning this MCP server (e.g., { Authorization: 'Bearer ...' }). Encrypted and persisted for periodic re-scans.",
			),
		connectionId: z
			.string()
			.optional()
			.describe(
				"Resolve auth from a Descope AIH outbound app connection (e.g., 'promptwatch-api-key'). The token is fetched from Descope Token Vault and combined with connectionHeader to build authHeaders automatically.",
			),
		connectionHeader: z
			.string()
			.optional()
			.default("Authorization")
			.describe(
				"Header name to use when resolving from connectionId (default: 'Authorization'). E.g., 'X-API-Key' for API key auth.",
			),
		connectionTemplate: z
			.string()
			.optional()
			.default("{token}")
			.describe(
				"Template for the header value when resolving from connectionId. Use {token} as placeholder. E.g., 'Bearer {token}' or '{token}'.",
			),
		definitions: z
			.strictObject({
				id: z.uuid().describe("Stable ID for reimporting this catalog listing"),
				tools: z
					.array(
						z.strictObject({
							name: z.string().min(1),
							title: z.string().optional(),
							description: z.string().optional(),
							inputSchema: ToolInputJsonSchemaSchema,
							outputSchema: ToolJsonSchemaSchema.optional(),
							annotations: ToolAnnotationsSchema.optional(),
							icons: z.array(ToolIconSchema).optional(),
							execution: z
								.strictObject({
									taskSupport: z
										.enum(TOOL_EXECUTION_TASK_SUPPORT_VALUES)
										.optional(),
								})
								.optional(),
							_meta: z.record(z.string(), JsonValueSchema).optional(),
						}),
					)
					.default([]),
				events: z
					.array(
						z.strictObject({
							name: z.string().min(1),
							description: z.string().optional(),
							delivery: z.array(z.enum(["poll", "webhook"])).min(1),
							inputSchema: ToolInputJsonSchemaSchema.optional(),
							payloadSchema: ToolJsonSchemaSchema.optional(),
						}),
					)
					.default([]),
			})
			.refine(({ tools, events }) => tools.length + events.length > 0, {
				message: "Supply at least one tool or event definition",
			})
			.refine(
				({ tools, events }) =>
					[tools, events].every(
						(items) =>
							new Set(items.map(({ name }) => name)).size === items.length,
					),
				{ message: "Tool and event names must be unique within their lists" },
			)
			.optional()
			.describe(
				"Tool and event definitions for a listing whose endpoint is supplied at install time",
			),
	})
	.refine(
		({ mcpEndpointUrl, definitions, authHeaders, connectionId }) =>
			!definitions ||
			(!mcpEndpointUrl &&
				authHeaders === undefined &&
				connectionId === undefined),
		{
			message:
				"Definition imports cannot include an upstream URL or scan credentials",
		},
	);

export type CreateFromEndpointInput = z.infer<
	typeof CreateFromEndpointInputSchema
>;

export const CreateFromEndpointOutputSchema = z.object({
	catalogApp: z.object({
		id: z.string(),
		slug: z.string().nullable(),
		name: z.string(),
		mcpEndpointNormalized: z.string().nullable(),
	}),
	created: z.boolean(),
	toolsDiscovered: z.number(),
	/** Null when tools/list was unavailable or incomplete. */
	signInRequiredToolsDiscovered: z
		.number()
		.int()
		.nonnegative()
		.nullable()
		.optional(),
	resourcesDiscovered: z.number(),
	promptsDiscovered: z.number(),
	eventsImported: z.number().int().nonnegative().optional(),
	transport: z.enum(["streamable-http", "sse"]).nullable(),
	serverName: z.string().nullable(),
	serverVersion: z.string().nullable(),
	healthStatus: z.string(),
	connectTimeMs: z.number().nullable(),
});
export type CreateFromEndpointOutput = z.infer<
	typeof CreateFromEndpointOutputSchema
>;

// ============================================================
// Sync Logs (Pipeline Insights)
// ============================================================

export const SyncLogSchema = z.object({
	id: z.string(),
	syncType: z.string(),
	source: z.string().nullable(),
	startedAt: z.string(),
	completedAt: z.string().nullable(),
	appsDiscovered: z.number().nullable(),
	appsUpdated: z.number().nullable(),
	appsRemoved: z.number().nullable(),
	appsFailed: z.number().nullable(),
	status: z.string().nullable(),
	error: z.string().nullable(),
});
export type SyncLog = z.infer<typeof SyncLogSchema>;

export const GetSyncLogsInputSchema = z.object({
	limit: z.number().int().min(1).max(50).optional().default(20),
});
export type GetSyncLogsInput = z.infer<typeof GetSyncLogsInputSchema>;

export const GetSyncLogsOutputSchema = z.object({
	logs: z.array(SyncLogSchema),
});
export type GetSyncLogsOutput = z.infer<typeof GetSyncLogsOutputSchema>;

/** One verified page of the guarded catalog history copy to LOGS_DB. */
export const CopyCatalogHistoryInputSchema = z.discriminatedUnion("table", [
	z.strictObject({
		table: z.literal("sync_logs"),
		before: z.iso.datetime({ precision: 3 }),
		after: z
			.strictObject({ startedAt: z.string().min(1), id: z.string().min(1) })
			.optional(),
	}),
	z.strictObject({
		table: z.literal("health_history"),
		before: z.iso.datetime({ precision: 3 }),
		after: z
			.strictObject({ checkedAt: z.string().min(1), id: z.string().min(1) })
			.optional(),
	}),
]);

export const CopyCatalogHistoryOutputSchema = z.strictObject({
	verifiedRows: z.int().nonnegative(),
	next: z
		.union([
			z.strictObject({ startedAt: z.string(), id: z.string() }),
			z.strictObject({ checkedAt: z.string(), id: z.string() }),
		])
		.nullable(),
});
