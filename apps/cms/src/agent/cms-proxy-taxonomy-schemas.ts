import * as z from "zod";
import {
	ListResponseSchema,
	TranslationsResponseSchema,
	GetResponseSchema,
	CmsLocaleSchema,
} from "./cms-proxy-shared-schemas";

export const TaxonomySchema = z
	.object({
		id: z.string().optional(),
		name: z.string(),
		label: z.string().optional(),
		labelSingular: z.string().nullable().optional(),
		hierarchical: z.boolean().optional(),
		collections: z.array(z.string()).optional(),
		locale: z.string().optional(),
		translationGroup: z.string().nullable().optional(),
	})
	.catchall(z.unknown());

export const TermSchema = z
	.object({
		id: z.string(),
		slug: z.string().optional(),
		label: z.string().optional(),
		parentId: z.string().nullable().optional(),
		description: z.string().nullable().optional(),
		locale: z.string().optional(),
		translationGroup: z.string().nullable().optional(),
		count: z.number().int().optional(),
	})
	.catchall(z.unknown());

const BylineSchema = z
	.object({
		id: z.string(),
		slug: z.string().optional(),
		displayName: z.string().optional(),
		bio: z.string().nullable().optional(),
		avatarMediaId: z.string().nullable().optional(),
		avatarStorageKey: z.string().nullable().optional(),
		avatarAlt: z.string().nullable().optional(),
		websiteUrl: z.string().nullable().optional(),
		userId: z.string().nullable().optional(),
		isGuest: z.boolean().optional(),
		locale: z.string().optional(),
		translationGroup: z.string().nullable().optional(),
		customFields: z.record(z.string(), z.unknown()).optional(),
	})
	.catchall(z.unknown());

const BylineFieldSchema = z
	.object({
		id: z.string(),
		slug: z.string(),
		label: z.string(),
		type: z.enum(["string", "text", "url", "boolean", "select"]),
		required: z.boolean(),
		translatable: z.boolean(),
		validation: z
			.object({
				options: z.array(z.string()).optional(),
			})
			.nullable()
			.optional(),
		sortOrder: z.number().int(),
		createdAt: z.string().optional(),
		updatedAt: z.string().optional(),
	})
	.catchall(z.unknown());

const BylineFieldUsageSchema = z
	.object({
		translatableValueCount: z.number().int().nonnegative(),
		groupValueCount: z.number().int().nonnegative(),
		totalAffectedRows: z.number().int().nonnegative(),
	})
	.catchall(z.unknown());

const TaxonomyListResponseSchema = z
	.object({
		data: z
			.object({ taxonomies: z.array(TaxonomySchema) })
			.catchall(z.unknown()),
	})
	.catchall(z.unknown());

const TaxonomyGetResponseSchema = z
	.object({
		data: z.object({ taxonomy: TaxonomySchema }).catchall(z.unknown()),
	})
	.catchall(z.unknown());

const TaxonomyTermsResponseSchema = z
	.object({
		data: z.object({ terms: z.array(TermSchema) }).catchall(z.unknown()),
	})
	.catchall(z.unknown());

const bylineFieldInput = z.object({
	slug: z
		.string()
		.regex(/^[a-z][a-z0-9_]*$/)
		.describe("Lowercase field slug, e.g. job_title or linkedin_url"),
	label: z.string().describe("Human-readable field label"),
	type: z.enum(["string", "text", "url", "boolean", "select"]),
	required: z.boolean().optional(),
	translatable: z
		.boolean()
		.optional()
		.describe(
			"Whether values are locale-specific. Set false for shared identifiers like LinkedIn URLs.",
		),
	validation: z
		.object({
			options: z.array(z.string()).optional(),
		})
		.nullable()
		.optional(),
	sortOrder: z.number().int().min(0).optional(),
});

export const CMS_PROXY_TAXONOMY_SCHEMAS = {
	taxonomy_list: {
		input: z.object({ locale: CmsLocaleSchema.optional() }),
		output: TaxonomyListResponseSchema,
	},
	taxonomy_get: {
		input: z.object({ name: z.string(), locale: CmsLocaleSchema.optional() }),
		output: TaxonomyGetResponseSchema,
	},
	taxonomy_translations: {
		input: z.object({ name: z.string(), locale: CmsLocaleSchema.optional() }),
		output: TranslationsResponseSchema(TaxonomySchema),
	},
	taxonomy_create: {
		input: z.object({
			name: z
				.string()
				.regex(/^[a-z][a-z0-9_]*$/)
				.max(63),
			label: z.string().min(1).max(200),
			labelSingular: z.string().min(1).max(200).optional(),
			hierarchical: z.boolean().optional(),
			collections: z
				.array(
					z
						.string()
						.regex(/^[a-z][a-z0-9_]*$/)
						.max(63),
				)
				.max(100)
				.optional(),
			locale: CmsLocaleSchema.optional(),
			translationOf: z.string().min(1).optional(),
		}),
	},
	taxonomy_update: {
		input: z.object({
			name: z.string(),
			label: z.string().min(1).max(200).optional(),
			labelSingular: z.string().min(1).max(200).nullable().optional(),
			hierarchical: z.boolean().optional(),
			collections: z.array(z.string()).max(100).optional(),
			locale: CmsLocaleSchema.optional(),
		}),
	},
	taxonomy_delete: {
		input: z.object({ name: z.string() }),
	},
	taxonomy_list_terms: {
		input: z
			.object({
				taxonomy: z
					.string()
					.describe("Taxonomy name (e.g. 'categories', 'tags')"),
				locale: CmsLocaleSchema.optional(),
				includeCounts: z.boolean().optional(),
				resolveFallback: z.boolean().optional(),
			})
			.strict(),
		output: TaxonomyTermsResponseSchema,
	},
	taxonomy_term_translations: {
		input: z.object({
			taxonomy: z.string(),
			termSlug: z.string(),
			locale: CmsLocaleSchema.optional(),
		}),
		output: TranslationsResponseSchema(TermSchema),
	},
	taxonomy_create_term: {
		input: z.object({
			taxonomy: z.string().describe("Taxonomy name"),
			slug: z
				.string()
				.min(1)
				.optional()
				.describe("URL-safe identifier; omit to derive from label"),
			label: z.string().describe("Display name"),
			parentId: z
				.string()
				.nullable()
				.optional()
				.describe("Parent term ID for hierarchical taxonomies"),
			description: z.string().optional(),
			locale: CmsLocaleSchema.optional(),
			translationOf: z
				.string()
				.min(1)
				.optional()
				.describe("Existing term ID to create a locale translation from"),
		}),
	},
	taxonomy_update_term: {
		input: z.object({
			taxonomy: z.string().describe("Taxonomy name"),
			termSlug: z.string().describe("Current slug of the term"),
			slug: z.string().optional().describe("New slug"),
			label: z.string().optional().describe("New label"),
			parentId: z
				.string()
				.nullable()
				.optional()
				.describe("New parent ID or null to detach"),
			description: z.string().optional(),
			locale: CmsLocaleSchema.optional().describe(
				"Locale for a slug shared by translated terms",
			),
		}),
	},
	taxonomy_delete_term: {
		input: z.object({
			taxonomy: z.string().describe("Taxonomy name"),
			termSlug: z.string().describe("Slug of the term to delete"),
			locale: CmsLocaleSchema.optional().describe(
				"Locale for a slug shared by translated terms",
			),
		}),
	},
	byline_list: {
		input: z.object({
			search: z.string().optional().describe("Search display names and slugs"),
			isGuest: z.boolean().optional().describe("Filter guest bylines"),
			userId: z.string().optional().describe("Filter by linked Emdash user ID"),
			locale: z
				.string()
				.optional()
				.describe(
					"Strict locale filter. Emdash 0.15+ byline credits hydrate only from a matching-locale byline.",
				),
			cursor: z.string().optional().describe("Pagination cursor"),
			limit: z.number().int().min(1).max(100).optional(),
		}),
		output: ListResponseSchema(BylineSchema),
	},
	byline_get: {
		input: z.object({
			id: z.string().describe("Byline ID"),
		}),
		output: GetResponseSchema(BylineSchema, false),
	},
	byline_create: {
		input: z.object({
			slug: z.string().describe("URL-safe byline slug"),
			displayName: z.string().describe("Public author name"),
			bio: z.string().nullable().optional(),
			avatarMediaId: z.string().nullable().optional(),
			websiteUrl: z.string().url().nullable().optional(),
			userId: z.string().nullable().optional(),
			isGuest: z.boolean().optional(),
			locale: z.string().optional().describe("Locale for this byline row"),
			translationOf: z
				.string()
				.optional()
				.describe(
					"Existing byline ID whose translation group should be reused",
				),
			customFields: z
				.record(z.string(), z.unknown())
				.optional()
				.describe(
					"Native Emdash 0.17 byline custom-field values keyed by registered field slug.",
				),
		}),
	},
	byline_update: {
		input: z.object({
			id: z.string().describe("Byline ID"),
			slug: z.string().optional(),
			displayName: z.string().optional(),
			bio: z.string().nullable().optional(),
			avatarMediaId: z.string().nullable().optional(),
			websiteUrl: z.string().url().nullable().optional(),
			userId: z.string().nullable().optional(),
			isGuest: z.boolean().optional(),
			customFields: z
				.record(z.string(), z.unknown())
				.optional()
				.describe(
					"Partial native Emdash 0.17 byline custom-field values keyed by registered field slug. Omit to preserve existing custom-field values.",
				),
		}),
	},
	byline_delete: {
		input: z.object({ id: z.string().min(1).describe("Byline ID") }),
		output: z.object({
			success: z.literal(true),
			data: z.object({ deleted: z.literal(true) }),
		}),
	},
	byline_translations: {
		input: z.object({
			id: z.string().describe("Source byline ID"),
		}),
		output: ListResponseSchema(BylineSchema),
	},
	byline_create_translation: {
		input: z.object({
			id: z.string().describe("Source byline ID"),
			locale: z.string().describe("Target locale"),
			slug: z.string().optional(),
			displayName: z.string().optional(),
			bio: z.string().nullable().optional(),
			avatarMediaId: z.string().nullable().optional(),
			websiteUrl: z.string().url().nullable().optional(),
		}),
	},
	list_byline_fields: {
		input: z.object({}),
		output: ListResponseSchema(BylineFieldSchema),
	},
	get_byline_field: {
		input: z.object({
			slug: z.string().describe("Byline field slug"),
		}),
		output: GetResponseSchema(BylineFieldSchema, false),
	},
	create_byline_field: {
		input: bylineFieldInput,
		output: GetResponseSchema(BylineFieldSchema, false),
	},
	update_byline_field: {
		input: bylineFieldInput
			.omit({ type: true })
			.extend({
				label: z.string().optional(),
			})
			.refine(
				(value) =>
					value.label !== undefined ||
					value.required !== undefined ||
					value.translatable !== undefined ||
					value.validation !== undefined ||
					value.sortOrder !== undefined,
				{ message: "At least one update field is required" },
			),
		output: GetResponseSchema(BylineFieldSchema, false),
	},
	delete_byline_field: {
		input: z.object({
			slug: z.string().describe("Byline field slug"),
		}),
	},
	get_byline_field_usage: {
		input: z.object({
			slug: z.string().describe("Byline field slug"),
		}),
		output: GetResponseSchema(BylineFieldUsageSchema, false),
	},
	reorder_byline_fields: {
		input: z.object({
			slugs: z
				.array(z.string())
				.describe(
					"Exact set of currently registered field slugs in desired order",
				),
		}),
		output: ListResponseSchema(BylineFieldSchema),
	},
} as const;
