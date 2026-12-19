import * as z from "zod";
import { AppWithToolsSchema } from "./app-tools";
import { AppIdParamSchema, SlugParamSchema } from "./common";

const ToolProjectionSchema = z.enum(["definition", "contract"]).optional();

export const AppWithToolsBySlugInputSchema = SlugParamSchema.extend({
	projection: ToolProjectionSchema,
	hostOrganizationId: z.string().min(1).optional(),
	endpointPrefixes: z
		.array(z.string().min(1))
		.optional()
		.describe(
			"Optional config.endpoint prefix allowlist, e.g. catalog or toolSchemaSync.",
		),
	toolIds: z
		.array(z.string().min(1))
		.optional()
		.describe("Optional app_tools.tool_id allowlist."),
});

export const AppsWithToolsBySlugsInputSchema = z.object({
	apps: z
		.array(
			z.object({
				slug: z.string().min(1),
				projection: ToolProjectionSchema,
				appId: z
					.string()
					.uuid()
					.optional()
					.describe(
						"Stable app id; when present the entry resolves by id and slug is only echoed.",
					),
				hostOrganizationId: z
					.string()
					.min(1)
					.optional()
					.describe(
						"Organization of the app that holds this entry; required for an id entry to resolve.",
					),
				endpointPrefixes: z
					.array(z.string().min(1))
					.optional()
					.describe(
						"Optional config.endpoint prefix allowlist for this entry.",
					),
				toolIds: z
					.array(z.string().min(1))
					.optional()
					.describe("Optional app_tools.tool_id allowlist."),
			}),
		)
		.min(1)
		.max(50),
});

export const AppsWithToolsBySlugsOutputSchema = z.object({
	results: z.array(
		AppWithToolsSchema.extend({
			/** Echoed request slug, so a caller can assert alignment. */
			slug: z.string(),
		}),
	),
});

export const AppWithToolsByIdInputSchema = AppIdParamSchema.extend({
	toolIds: z.array(z.string().min(1)).min(1).max(50).optional(),
});
