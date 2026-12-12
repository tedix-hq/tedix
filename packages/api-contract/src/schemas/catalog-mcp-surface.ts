import { JsonValueSchema } from "./common";
import {
	TOOL_EXECUTION_TASK_SUPPORT_VALUES,
	ToolIconSchema,
	ToolInputJsonSchemaSchema,
	ToolJsonSchemaSchema,
} from "./tools";
import { ToolAnnotationsSchema } from "@tedix/api-contract/schemas/tool-policy-metadata";
import * as z from "zod";

// ============================================================
// MCP Tool Schema
// ============================================================

export const CatalogMcpToolSchema = z.object({
	id: z.string(),
	toolName: z.string(),
	title: z.string().nullable().optional(),
	description: z.string().nullable(),
	inputSchema: ToolInputJsonSchemaSchema,
	outputSchema: ToolJsonSchemaSchema.nullable().optional(),
	icons: z
		.array(ToolIconSchema)
		.nullable()
		.optional()
		.describe(
			"Optional upstream icon metadata; null or absence means no icon was observed.",
		),
	executionTaskSupport: z
		.enum(TOOL_EXECUTION_TASK_SUPPORT_VALUES)
		.nullable()
		.optional(),
	annotations: ToolAnnotationsSchema.nullable(),
	meta: z.record(z.string(), JsonValueSchema).nullable().optional(),
	/** Null or absent when the tool makes no recognized sign-in declaration. */
	signInRequired: z.boolean().nullable().optional(),
	detectedAt: z.string(),
	lastSeenAt: z.string(),
	removedAt: z.string().nullable(),
});
export type CatalogMcpTool = z.infer<typeof CatalogMcpToolSchema>;

/**
 * MCP tool schema with test metrics and example I/O for API responses
 */
export const CatalogMcpToolWithMetricsSchema = CatalogMcpToolSchema.extend({
	lastTestedAt: z.string().nullable(),
	testSuccessRate: z.number().nullable(),
	avgLatencyMs: z.number().nullable(),
	testCount: z.number().nullable(),
	// Example I/O from successful tests
	exampleInput: z.record(z.string(), JsonValueSchema).nullable(),
	exampleOutput: JsonValueSchema.nullable(),
});
export type CatalogMcpToolWithMetrics = z.infer<
	typeof CatalogMcpToolWithMetricsSchema
>;

export const CatalogMcpResourceSchema = z.object({
	id: z.string(),
	uri: z.string(),
	name: z.string().nullable(),
	title: z.string().nullable(),
	description: z.string().nullable(),
	mimeType: z.string().nullable(),
	icons: z.array(ToolIconSchema).nullable().optional(),
	annotations: z
		.object({
			// Keep the observed catalog value lossless. Upstream metadata is
			// persisted before any protocol-facing validation is applied.
			audience: z
				.array(z.string())
				.optional()
				.describe(
					"Optional upstream audience annotation, retained losslessly.",
				),
			priority: z
				.number()
				.optional()
				.describe("Optional upstream priority annotation."),
			lastModified: z
				.string()
				.optional()
				.describe("Optional upstream last-modified annotation."),
		})
		.nullable()
		.optional()
		.describe(
			"Optional MCP annotations; null or absence reflects upstream omission or legacy rows.",
		),
	meta: z
		.record(z.string(), JsonValueSchema)
		.nullable()
		.optional()
		.describe("Optional upstream extension metadata, preserved when supplied."),
	detectedAt: z.string(),
	lastSeenAt: z.string(),
	removedAt: z.string().nullable(),
});
export type CatalogMcpResource = z.infer<typeof CatalogMcpResourceSchema>;

export const CatalogMcpResourceTemplateSchema = z.object({
	id: z.string(),
	name: z.string(),
	title: z.string().nullable(),
	uriTemplate: z.string(),
	description: z.string().nullable(),
	mimeType: z.string().nullable(),
	icons: z
		.array(ToolIconSchema)
		.nullable()
		.optional()
		.describe(
			"Optional upstream icon metadata; null or absence means no icon was observed.",
		),
	annotations: z
		.object({
			audience: z
				.array(z.string())
				.optional()
				.describe(
					"Optional upstream audience annotation, retained losslessly.",
				),
			priority: z
				.number()
				.optional()
				.describe("Optional upstream priority annotation."),
			lastModified: z
				.string()
				.optional()
				.describe("Optional upstream last-modified annotation."),
		})
		.nullable()
		.optional()
		.describe(
			"Optional MCP annotations; null or absence reflects upstream omission or legacy rows.",
		),
	meta: z
		.record(z.string(), JsonValueSchema)
		.nullable()
		.optional()
		.describe("Optional upstream extension metadata, preserved when supplied."),
	detectedAt: z.string(),
	lastSeenAt: z.string(),
	removedAt: z.string().nullable(),
});
export type CatalogMcpResourceTemplate = z.infer<
	typeof CatalogMcpResourceTemplateSchema
>;

export const CatalogMcpPromptSchema = z.object({
	id: z.string(),
	promptName: z.string(),
	title: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Optional display title added by newer servers; older catalog rows may omit it.",
		),
	description: z.string().nullable(),
	arguments: z
		.array(
			z.object({
				name: z.string(),
				description: z.string().optional(),
				required: z.boolean().optional(),
			}),
		)
		.nullable(),
	icons: z
		.array(ToolIconSchema)
		.nullable()
		.optional()
		.describe(
			"Optional upstream icon metadata; null or absence means no icon was observed.",
		),
	annotations: z
		.object({
			audience: z
				.array(z.string())
				.optional()
				.describe(
					"Optional upstream audience annotation, retained losslessly.",
				),
			priority: z
				.number()
				.optional()
				.describe("Optional upstream priority annotation."),
			lastModified: z
				.string()
				.optional()
				.describe("Optional upstream last-modified annotation."),
		})
		.nullable()
		.optional()
		.describe(
			"Optional MCP annotations; null or absence reflects upstream omission or legacy rows.",
		),
	meta: z
		.record(z.string(), JsonValueSchema)
		.nullable()
		.optional()
		.describe("Optional upstream extension metadata, preserved when supplied."),
	detectedAt: z.string(),
	lastSeenAt: z.string(),
	removedAt: z.string().nullable(),
});

export const CatalogMcpSkillSchema = z.object({
	id: z.string(),
	skillUri: z.string(),
	frontmatter: z.record(z.string(), JsonValueSchema),
	resources: z.union([
		z.array(
			z.object({
				uri: z.string(),
				digest: z.string(),
				size: z.number().int().nonnegative(),
			}),
		),
		z.literal("dynamic"),
	]),
	detectedAt: z.string(),
	lastSeenAt: z.string(),
});
export type CatalogMcpPrompt = z.infer<typeof CatalogMcpPromptSchema>;
