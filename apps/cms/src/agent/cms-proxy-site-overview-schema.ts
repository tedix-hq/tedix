import * as z from "zod";
import { CollectionSchema } from "./cms-proxy-blocks-schemas";
import { ContentItemSchema } from "./cms-proxy-content-item-schemas";
import { MenuSchema } from "./cms-proxy-menu-schemas";
import { TaxonomySchema } from "./cms-proxy-taxonomy-schemas";

const OverviewCollectionSchema = CollectionSchema.extend({
	fields: CollectionSchema.shape.fields.nullable(),
	fieldCount: z.number().int().nullable(),
});

const OverviewErrorsSchema = z
	.object({ schemas: z.record(z.string(), z.string()).optional() })
	.catchall(z.string());

export const CMS_PROXY_SITE_OVERVIEW_SCHEMA = {
	input: z.object({
		locale: z
			.string()
			.optional()
			.describe("Locale for menu and recent-content context"),
		collections: z
			.array(z.string())
			.optional()
			.describe(
				"Collections to sample when includeRecentContent=true. Defaults to posts/pages when present.",
			),
		includeRecentContent: z
			.boolean()
			.optional()
			.describe(
				"Include a small recent-content sample per selected collection. Defaults to false.",
			),
		recentLimit: z
			.number()
			.int()
			.min(1)
			.max(20)
			.optional()
			.describe("Recent content items per selected collection"),
		includeMenus: z
			.boolean()
			.optional()
			.describe("Include menu summaries. Defaults to true."),
		includeTaxonomies: z
			.boolean()
			.optional()
			.describe("Include taxonomy summaries. Defaults to true."),
		includePlugins: z
			.boolean()
			.optional()
			.describe("Include plugin source/status summary. Defaults to true."),
		maxFieldsPerCollection: z
			.number()
			.int()
			.min(0)
			.max(50)
			.optional()
			.describe("Maximum field summaries per collection. Defaults to 16."),
	}),
	output: z
		.object({
			orgSlug: z.string(),
			environment: z.string(),
			site: z.object({
				templateSlug: z.string().nullable(),
				publicUrl: z.string().nullable(),
				activeBundleVersion: z.number().int().nullable(),
				sourceRevision: z
					.object({
						kind: z.enum(["artifacts_commit", "editable_source_digest"]),
						value: z.string(),
					})
					.nullable(),
			}),
			locale: z.string().optional(),
			authModes: z.array(z.enum(["jwt", "pat", "internal"])),
			settings: z.record(z.string(), z.unknown()).optional(),
			collections: z.array(OverviewCollectionSchema),
			menus: z.array(MenuSchema).optional(),
			taxonomies: z.array(TaxonomySchema).optional(),
			plugins: z.record(z.string(), z.unknown()).optional(),
			databaseRuntime: z.record(z.string(), z.unknown()).optional(),
			mediaRuntime: z.record(z.string(), z.unknown()).optional(),
			recentContent: z
				.record(z.string(), z.array(ContentItemSchema))
				.optional(),
			errors: OverviewErrorsSchema.optional(),
			operatorHints: z.array(z.string()),
		})
		.catchall(z.unknown()),
} as const;
