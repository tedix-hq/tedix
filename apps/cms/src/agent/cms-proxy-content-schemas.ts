import { contentSeoInput, calendarQuery } from "emdash/api/schemas";
import * as z from "zod";
import {
	contentBylinesSchema,
	contentReferencesSchema,
} from "./cms-proxy-content-field-schemas";
import {
	ContentAuthorSchema,
	ContentCompareResponseSchema,
	ContentCreateResponseSchema,
	ContentItemSchema,
	ContentTranslationsResponseSchema,
	RevisionSchema,
} from "./cms-proxy-content-item-schemas";
import {
	ListResponseSchema,
	GetResponseSchema,
} from "./cms-proxy-shared-schemas";
import { TermSchema } from "./cms-proxy-taxonomy-schemas";

export const CMS_PROXY_CONTENT_SCHEMAS = {
	content_list: {
		input: z.object({
			collection: z
				.string()
				.describe("Collection slug (e.g. 'posts', 'pages')"),
			q: z.string().optional().describe("Native Emdash content search query"),
			status: z
				.enum(["draft", "published", "scheduled"])
				.optional()
				.describe("Filter by status"),
			limit: z
				.number()
				.int()
				.min(1)
				.max(100)
				.optional()
				.describe("Max items (default 50)"),
			cursor: z.string().optional().describe("Pagination cursor"),
			orderBy: z.string().optional().describe("Field to sort by"),
			order: z.enum(["asc", "desc"]).optional().describe("Sort direction"),
			locale: z.string().optional().describe("Filter by locale"),
			authorId: z
				.string()
				.optional()
				.describe(
					"Filter to entries authored by this Emdash user ID. Use list_content_authors first when you need valid IDs.",
				),
			dateField: z
				.enum(["createdAt", "updatedAt", "publishedAt"])
				.optional()
				.describe(
					"Timestamp field for dateFrom/dateTo filtering. Required when using either date bound.",
				),
			dateFrom: z
				.string()
				.optional()
				.describe(
					"Inclusive ISO date or datetime lower bound. Requires dateField.",
				),
			dateTo: z
				.string()
				.optional()
				.describe(
					"Inclusive ISO date or datetime upper bound. Requires dateField.",
				),
		}),
		output: ListResponseSchema(ContentItemSchema),
	},
	list_content_authors: {
		input: z.object({
			collection: z
				.string()
				.describe("Collection slug (e.g. 'posts', 'pages')"),
		}),
		output: ListResponseSchema(ContentAuthorSchema),
	},
	list_content_byline_entries: {
		input: z.object({
			collection: z
				.string()
				.describe("Collection slug (e.g. 'posts', 'pages')"),
			bylineId: z
				.string()
				.optional()
				.describe(
					"Byline row ID or translation group. Accepts IDs from list_content_authors byline-only rows or byline_list.",
				),
			bylineIds: z
				.array(z.string())
				.optional()
				.describe(
					"One or more byline row IDs or translation groups. Matches any supplied ID.",
				),
			q: z.string().optional().describe("Native Emdash content search query"),
			status: z
				.enum(["draft", "published", "scheduled"])
				.optional()
				.describe("Native status filter"),
			limit: z
				.number()
				.int()
				.min(1)
				.max(100)
				.optional()
				.describe("Max matching items to return (default 50)"),
			includeInferredBylines: z
				.boolean()
				.optional()
				.describe(
					"Also include credits inferred from the entry author when there is no explicit credit; defaults to false",
				),
			cursor: z
				.string()
				.optional()
				.describe(
					"Opaque native cursor returned by the previous filtered page.",
				),
			orderBy: z.string().optional().describe("Field to sort by"),
			order: z.enum(["asc", "desc"]).optional().describe("Sort direction"),
			locale: z.string().optional().describe("Native locale filter"),
			authorId: z
				.string()
				.optional()
				.describe("Optional native authorId prefilter"),
			dateField: z
				.enum(["createdAt", "updatedAt", "publishedAt"])
				.optional()
				.describe(
					"Timestamp field for dateFrom/dateTo prefiltering. Required when using either date bound.",
				),
			dateFrom: z
				.string()
				.optional()
				.describe(
					"Inclusive ISO date or datetime lower bound. Requires dateField.",
				),
			dateTo: z
				.string()
				.optional()
				.describe(
					"Inclusive ISO date or datetime upper bound. Requires dateField.",
				),
		}),
		output: ListResponseSchema(ContentItemSchema),
	},
	list_calendar_entries: {
		input: z
			.fromJSONSchema(calendarQuery.toJSONSchema({ io: "input" }))
			.refine((args) => calendarQuery.safeParse(args).success, {
				message:
					"Invalid native calendar range; to must be after from and at most 62 days later",
			}),
		output: z.object({
			success: z.literal(true),
			data: z.object({
				items: z.array(
					z.object({
						collection: z.string(),
						id: z.string(),
						locale: z.string(),
						title: z.string(),
						status: z.string(),
						kind: z.enum(["published", "scheduled"]),
						at: z.string(),
					}),
				),
				nextCursor: z.string().optional(),
			}),
		}),
	},
	content_get: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID (ULID) or slug"),
			locale: z.string().optional().describe("Locale for slug lookup"),
		}),
		output: GetResponseSchema(ContentItemSchema),
	},
	content_preview_url: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			expiresIn: z
				.enum(["15m", "1h", "4h", "24h"])
				.optional()
				.describe("Preview lifetime; defaults to one hour"),
			pathPattern: z
				.string()
				.max(256)
				.regex(/^\/(?!\/)[^?#]*$/)
				.regex(
					/^(?:[^{}]|\{(?:collection|id|locale)\})*$/,
					"Preview overrides support only {collection}, {id}, and {locale}; omit pathPattern to use the collection URL pattern with {slug}, or provide a concrete path",
				)
				.optional()
				.describe(
					"Absolute site path, such as /, /de/, or /posts/{id}; supports {collection}, {id}, and {locale}, not {slug}; no query or fragment",
				),
		}),
		output: z.object({
			success: z.literal(true),
			data: z.object({
				url: z
					.string()
					.regex(/^\/(?!\/)[^\s#]*[?&]_preview=/)
					.describe("Site-relative URL with Emdash's signed preview token"),
				expiresAt: z.number().int(),
			}),
		}),
	},
	content_create: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			data: z
				.record(z.string(), z.unknown())
				.describe("Field values matching collection schema"),
			slug: z
				.string()
				.optional()
				.describe("URL slug (auto-generated if omitted)"),
			status: z
				.enum(["draft"])
				.optional()
				.describe(
					"Initial status. Emdash creates drafts; use cms_*.content_publish to publish.",
				),
			locale: z.string().optional().describe("Locale"),
			translationOf: z
				.string()
				.optional()
				.describe("ID of item this is a translation of"),
			references: contentReferencesSchema.optional(),
		}),
		output: ContentCreateResponseSchema,
	},
	content_update: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			data: z
				.record(z.string(), z.unknown())
				.optional()
				.describe("Custom field values to update"),
			slug: z.string().optional().describe("New URL slug"),
			status: z
				.enum(["draft"])
				.optional()
				.describe("New status. Use cms_*.content_publish to publish."),
			seo: contentSeoInput
				.optional()
				.describe(
					"Native SEO metadata; omitted fields remain unchanged, null clears",
				),
			bylines: contentBylinesSchema,
			publishedAt: z
				.string()
				.optional()
				.describe(
					"ISO timestamp; back-date or schedule (requires content:publish_any scope)",
				),
			references: contentReferencesSchema.optional(),
			migrateBlocks: z
				.boolean()
				.optional()
				.describe("Allow retained blocks to move to the active type version"),
			replaceBlocks: z
				.boolean()
				.optional()
				.describe(
					"Replace an existing blocks array with an entirely keyless array",
				),
			_rev: z.string().describe("Revision token for conflict detection"),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Write anyway if a human editor has this entry open (409 ENTRY_LOCKED). Only set this after checking who holds the lock — it can discard their unsaved changes.",
				),
		}),
	},
	content_get_terms: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			taxonomy: z.string().describe("Taxonomy name (e.g. 'tag' or 'category')"),
		}),
		output: z
			.object({
				terms: z.array(TermSchema).optional(),
				items: z.array(TermSchema).optional(),
				data: z
					.object({
						terms: z.array(TermSchema).optional(),
						items: z.array(TermSchema).optional(),
					})
					.catchall(z.unknown())
					.optional(),
			})
			.catchall(z.unknown()),
	},
	content_set_terms: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			taxonomy: z.string().describe("Taxonomy name (e.g. 'tag' or 'category')"),
			termIds: z
				.array(z.string())
				.describe("Term IDs to assign; empty array clears the taxonomy."),
		}),
	},
	content_delete: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Delete anyway if a human editor has this entry open (409 ENTRY_LOCKED).",
				),
		}),
	},
	content_restore: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
		}),
	},
	content_permanent_delete: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Delete anyway if a human editor has this entry open (409 ENTRY_LOCKED).",
				),
		}),
	},
	content_publish: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
			publishedAt: z
				.string()
				.optional()
				.describe(
					"ISO publication timestamp override (requires publish-any access)",
				),
			_rev: z
				.string()
				.describe(
					"Opaque revision token from content_get for conflict detection",
				),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Publish anyway if a human editor has this entry open (409 ENTRY_LOCKED).",
				),
		}),
	},
	content_unpublish: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
			_rev: z
				.string()
				.describe(
					"Required opaque token from content_get; re-read after CONFLICT",
				),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Unpublish anyway if a human editor has this entry open (409 ENTRY_LOCKED).",
				),
		}),
	},
	content_schedule: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
			scheduledAt: z
				.string()
				.describe("ISO 8601 datetime (e.g. '2025-06-01T09:00:00Z')"),
			_rev: z
				.string()
				.describe(
					"Required opaque token from content_get; re-read after CONFLICT",
				),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Schedule anyway if a human editor has this entry open (409 ENTRY_LOCKED).",
				),
		}),
	},
	content_unschedule: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
		}),
	},
	content_compare: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
		}),
		output: ContentCompareResponseSchema,
	},
	content_discard_draft: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			locale: z
				.string()
				.optional()
				.describe("Locale for slug lookup on multi-locale sites"),
			_rev: z
				.string()
				.describe(
					"Required opaque token from content_get; re-read after CONFLICT",
				),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Discard anyway if a human editor has this entry open (409 ENTRY_LOCKED).",
				),
		}),
	},
	content_list_trashed: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			limit: z.number().int().min(1).max(100).optional().describe("Max items"),
			cursor: z.string().optional().describe("Pagination cursor"),
		}),
		output: ListResponseSchema(ContentItemSchema),
	},
	content_duplicate: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug to duplicate"),
		}),
	},
	content_translations: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
		}),
		output: ContentTranslationsResponseSchema,
	},
	revision_list: {
		input: z.object({
			collection: z.string().describe("Collection slug"),
			id: z.string().describe("Content item ID or slug"),
			limit: z.number().int().min(1).max(50).optional(),
		}),
		output: ListResponseSchema(RevisionSchema),
	},
	revision_restore: {
		input: z.object({
			revisionId: z.string().describe("Revision ID to restore"),
			overrideLock: z
				.boolean()
				.optional()
				.describe(
					"Restore anyway if another editor holds this entry. Only set after checking the holder; this can discard their unsaved changes.",
				),
		}),
	},
} as const;
