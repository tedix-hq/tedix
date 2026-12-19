import * as z from "zod";
import { AppSchema } from "./app";
import { McpConfigSchema } from "./app-mcp-config";

export const ProvisionAppInputSchema = z.object({
	organizationId: z.uuid().optional(),
	slug: z
		.string()
		.min(1)
		.max(63)
		.regex(/^[a-z0-9-]+$/, "lowercase letters, digits, hyphens"),
	name: z.string().min(1).max(100),
	description: z.string().max(500).nullable().optional(),
	pattern: z
		.enum(["materialized", "customer", "aggregator"])
		.optional()
		.default("customer"),
	mcpConfig: McpConfigSchema.partial().optional(),
	aggregateApps: z
		.array(
			z.object({
				slug: z.string(),
				appId: z.string().uuid().describe("Stable app id this entry links to."),
				prefix: z.string().optional(),
				connectionLabel: z.string().optional(),
				connectionProviderId: z.string().optional(),
				connectionScope: z.enum(["tenant", "user", "hybrid"]).optional(),
				connectionScopes: z.array(z.string()).optional(),
			}),
		)
		.optional(),
	registerDescopeAih: z.boolean().optional().default(false),
});

export const ProvisionAppOutputSchema = z.object({
	app: AppSchema,
	descopeResourceId: z.string().nullable(),
});
