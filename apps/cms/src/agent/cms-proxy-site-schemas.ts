import {
	notFoundListResponseSchema,
	notFoundSummaryResponseSchema,
	redirectListResponseSchema,
	redirectSchema,
} from "emdash/api/schemas";
import * as z from "zod";
import { ContentItemSchema } from "./cms-proxy-content-item-schemas";
import { TaxonomySchema } from "./cms-proxy-taxonomy-schemas";
import { CollectionSchema } from "./cms-proxy-blocks-schemas";
import {
	ListResponseSchema,
	TranslationsResponseSchema,
	GetResponseSchema,
	CmsLocaleSchema,
} from "./cms-proxy-shared-schemas";

// Emdash redirect rules: 3xx statuses need a destination; 410 and 451 are terminal.
const REDIRECT_STATUSES = [301, 302, 307, 308] as const;

const RedirectRuleType = z
	.union([...REDIRECT_STATUSES, 410, 451].map((code) => z.literal(code)))
	.describe(
		"HTTP status: 301/308 permanent, 302/307 temporary, 410 gone or 451 unavailable (410 and 451 take no destination). New rules default to 301",
	);

const RedirectPath = z
	.string()
	.min(1)
	.describe(
		"Site path starting with /. Patterns use [param] and [...rest] segments, for example /blog/[slug]",
	);

const RedirectDestination = z
	.string()
	.describe(
		"Site path starting with / for 3xx rules; omit or use an empty string for 410 and 451",
	);

const redirectOutput = z.object({
	success: z.literal(true),
	data: z.fromJSONSchema(redirectSchema.toJSONSchema()),
});

const MenuItemSchema: z.ZodType = z.lazy(() =>
	z
		.object({
			id: z.string(),
			label: z.string().optional(),
			type: z.string().optional(),
			customUrl: z.string().nullable().optional(),
			referenceCollection: z.string().nullable().optional(),
			referenceId: z.string().nullable().optional(),
			titleAttr: z.string().nullable().optional(),
			target: z.string().nullable().optional(),
			cssClasses: z.string().nullable().optional(),
			parentId: z.string().nullable().optional(),
			sortOrder: z.number().int().optional(),
			children: z.array(MenuItemSchema).optional(),
		})
		.catchall(z.unknown()),
);

const MenuSchema = z
	.object({
		id: z.string().optional(),
		name: z.string(),
		label: z.string().optional(),
		locale: z.string().nullable().optional(),
		translationGroup: z.string().nullable().optional(),
		items: z.array(MenuItemSchema).optional(),
	})
	.catchall(z.unknown());

const OverviewCollectionSchema = CollectionSchema.extend({
	fields: CollectionSchema.shape.fields.nullable(),
	fieldCount: z.number().int().nullable(),
});

const OverviewErrorsSchema = z
	.object({ schemas: z.record(z.string(), z.string()).optional() })
	.catchall(z.string());

const transferOperationId = z.string().regex(/^[0-9A-Za-z_-]{1,64}$/);

const transferApprovalId = z.string().min(1).max(64);

const transferDigest = z.string().regex(/^sha256:[0-9a-f]{64}$/);

const portableId = z
	.string()
	.min(1)
	.max(1024)
	.regex(/^[\x21-\x7e]+$/);

const importDecisions = z.strictObject({
	principalMappings: z.record(portableId, portableId.nullable()).optional(),
	siteTitle: z.enum(["package", "target"]).optional(),
	siteTagline: z.enum(["package", "target"]).optional(),
});

const bridgeInput = z.object({
	sourceSlug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
	targetSlug: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
	exportOperationId: transferOperationId,
});

export const CMS_PROXY_SITE_SCHEMAS = {
	site_transfer_prepare_export: {
		input: bridgeInput,
	},
	site_transfer_create_import: {
		input: bridgeInput.extend({
			importOperationId: transferOperationId.optional(),
			limit: z.number().int().min(1).max(2).optional(),
			cursor: z.string().min(1).max(2048).optional(),
		}),
	},
	site_transfer_capabilities: {
		input: z.object({}),
	},
	site_export_start: {
		input: z.object({
			comments: z.boolean().optional(),
			approvalId: transferApprovalId.optional(),
		}),
	},
	site_export_status: {
		input: z.object({
			operationId: transferOperationId,
			advance: z.boolean().optional(),
		}),
	},
	site_import_analyze: {
		input: z.object({
			operationId: transferOperationId,
			decisions: importDecisions.optional(),
		}),
	},
	site_import_start: {
		input: z.object({
			operationId: transferOperationId,
			packageDigest: transferDigest,
			planDigest: transferDigest,
			approvalId: transferApprovalId.optional(),
		}),
	},
	site_import_status: {
		input: z.object({ operationId: transferOperationId }),
	},
	site_import_resume: {
		input: z.object({ operationId: transferOperationId }),
	},
	site_import_receipt: {
		input: z.object({ operationId: transferOperationId }),
	},
	get_site_overview: {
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
	},
	list_redirects: {
		input: z.object({
			search: z
				.string()
				.optional()
				.describe("Match text in the source or destination path"),
			group: z.string().optional().describe("Only rules in this group"),
			enabled: z.boolean().optional(),
			auto: z
				.boolean()
				.optional()
				.describe("true lists rules Emdash created when a slug changed"),
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().max(2048).optional(),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(redirectListResponseSchema.toJSONSchema()),
		}),
	},
	get_redirect: {
		input: z.object({ id: z.string().min(1) }),
		output: redirectOutput,
	},
	create_redirect: {
		input: z
			.object({
				source: RedirectPath,
				destination: RedirectDestination.optional(),
				type: RedirectRuleType.optional(),
				enabled: z.boolean().optional().describe("Defaults to true"),
				groupName: z.string().nullable().optional(),
			})
			.refine(
				(rule) =>
					!REDIRECT_STATUSES.includes(
						(rule.type ?? 301) as (typeof REDIRECT_STATUSES)[number],
					) || !!rule.destination,
				{
					message: "destination is required for 301, 302, 307 and 308",
					path: ["destination"],
				},
			),
		output: redirectOutput,
	},
	update_redirect: {
		input: z.object({
			id: z.string().min(1),
			source: RedirectPath.optional(),
			destination: RedirectDestination.optional(),
			type: RedirectRuleType.optional(),
			enabled: z.boolean().optional(),
			groupName: z.string().nullable().optional(),
		}),
		output: redirectOutput,
	},
	delete_redirect: {
		input: z.object({ id: z.string().min(1) }),
	},
	list_404_log: {
		input: z.object({
			search: z.string().optional().describe("Match text in the missed path"),
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().max(2048).optional(),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(notFoundListResponseSchema.toJSONSchema()),
		}),
	},
	get_404_summary: {
		input: z.object({
			limit: z
				.number()
				.int()
				.min(1)
				.max(100)
				.optional()
				.describe("Number of paths to return, most frequent first"),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.fromJSONSchema(notFoundSummaryResponseSchema.toJSONSchema()),
		}),
	},
	menu_list: {
		input: z.object({
			locale: z
				.string()
				.optional()
				.describe("Locale filter, e.g. 'en' or 'de'"),
		}),
		output: ListResponseSchema(MenuSchema),
	},
	menu_get: {
		input: z.object({
			name: z.string().describe("Menu name"),
			locale: z
				.string()
				.optional()
				.describe("Locale to resolve when the menu exists in multiple locales"),
		}),
		output: GetResponseSchema(MenuSchema, false),
	},
	menu_translations: {
		input: z.object({ name: z.string(), locale: CmsLocaleSchema.optional() }),
		output: TranslationsResponseSchema(MenuSchema),
	},
	menu_create: {
		input: z.object({
			name: z.string().describe("Stable identifier (lowercase, underscores)"),
			label: z.string().describe("Display name"),
			locale: z
				.string()
				.optional()
				.describe("Locale for this menu, e.g. 'en' or 'de'"),
			translationOf: z
				.string()
				.optional()
				.describe(
					"Existing menu ID to create this locale variant from; requires locale",
				),
		}),
	},
	menu_update: {
		input: z.object({
			name: z.string().describe("Menu name"),
			label: z.string().describe("New display label"),
			locale: z.string().optional().describe("Locale of the menu to update"),
		}),
	},
	menu_delete: {
		input: z.object({
			name: z.string().describe("Menu name"),
			locale: z.string().optional().describe("Locale of the menu to delete"),
		}),
	},
	menu_set_items: {
		input: z.object({
			name: z.string().describe("Menu name"),
			locale: z.string().optional().describe("Locale of the menu to rewrite"),
			items: z.array(
				z.object({
					label: z.string().describe("Item display text"),
					type: z
						.enum(["custom", "page", "post", "taxonomy", "collection"])
						.describe("Item kind"),
					customUrl: z.string().optional().describe("URL for type='custom'"),
					referenceCollection: z.string().optional(),
					referenceId: z.string().optional(),
					titleAttr: z.string().optional(),
					target: z.string().optional(),
					cssClasses: z.string().optional(),
					parentIndex: z
						.number()
						.int()
						.nonnegative()
						.optional()
						.describe("Array index of parent item for nesting"),
				}),
			),
		}),
	},
	settings_get: {
		input: z.object({}),
		output: z
			.object({
				title: z.string().nullable().optional(),
				tagline: z.string().nullable().optional(),
				logo: z.record(z.string(), z.unknown()).nullable().optional(),
				favicon: z.record(z.string(), z.unknown()).nullable().optional(),
				url: z.string().nullable().optional(),
				postsPerPage: z.number().int().nullable().optional(),
				dateFormat: z.string().nullable().optional(),
				timezone: z.string().nullable().optional(),
				social: z.record(z.string(), z.unknown()).nullable().optional(),
				seo: z.record(z.string(), z.unknown()).nullable().optional(),
				data: z.record(z.string(), z.unknown()).optional(),
			})
			.catchall(z.unknown()),
	},
	settings_update: {
		input: z.object({
			title: z.string().optional().describe("Site title"),
			tagline: z.string().optional(),
			logo: z
				.object({ mediaId: z.string(), alt: z.string().optional() })
				.describe(
					"Native Emdash logo media reference. Use media_upload or media_search first.",
				)
				.optional(),
			favicon: z
				.object({ mediaId: z.string(), alt: z.string().optional() })
				.describe(
					"Native Emdash favicon media reference. Use media_upload or media_search first.",
				)
				.optional(),
			url: z.string().optional().describe("Canonical site URL"),
			postsPerPage: z.number().int().min(1).max(100).optional(),
			dateFormat: z.string().optional(),
			timezone: z.string().optional(),
			social: z
				.object({
					twitter: z.string().optional(),
					github: z.string().optional(),
					facebook: z.string().optional(),
					instagram: z.string().optional(),
					linkedin: z.string().optional(),
					youtube: z.string().optional(),
				})
				.optional(),
			seo: z
				.object({
					titleSeparator: z.string().optional(),
					defaultOgImage: z
						.object({ mediaId: z.string(), alt: z.string().optional() })
						.describe(
							"Native Emdash site-wide fallback social image. EmDashHead emits it as og:image, twitter:image, and BlogPosting image when a page has no own image.",
						)
						.optional(),
					additionalSitemaps: z
						.array(z.string().regex(/^\/sitemap-[a-z0-9][a-z0-9_-]*\.xml$/))
						.max(20)
						.optional(),
					robotsTxt: z.string().optional(),
					googleVerification: z.string().optional(),
					bingVerification: z.string().optional(),
				})
				.optional(),
		}),
	},
	complete_existing_setup: {
		input: z.object({}).strict(),
	},
	list_forms: {
		input: z.record(z.string(), z.unknown()),
	},
	create_form: {
		input: z.record(z.string(), z.unknown()),
	},
	update_form: {
		input: z.record(z.string(), z.unknown()),
	},
	list_form_submissions: {
		input: z.record(z.string(), z.unknown()),
	},
	get_form_submission: {
		input: z.record(z.string(), z.unknown()),
	},
} as const;
