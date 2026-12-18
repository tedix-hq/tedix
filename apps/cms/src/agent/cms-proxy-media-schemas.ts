import { searchEnableBody } from "emdash/api/schemas";
import * as z from "zod";
import {
	ListResponseSchema,
	GetResponseSchema,
	blockSlug,
} from "./cms-proxy-shared-schemas";

const MediaItemSchema = z
	.object({
		id: z.string(),
		filename: z.string().optional(),
		mimeType: z.string().optional(),
		mime_type: z.string().optional(),
		size: z.number().int().optional(),
		width: z.number().int().nullable().optional(),
		height: z.number().int().nullable().optional(),
		alt: z.string().nullable().optional(),
		caption: z.string().nullable().optional(),
		storageKey: z.string().optional(),
		storage_key: z.string().optional(),
		blurhash: z.string().nullable().optional(),
		folderId: z.string().nullable().optional(),
		usage: z
			.object({
				count: z.number().int().nonnegative().nullable(),
				coverage: z.object({
					scope: z.literal("all_content_collections"),
					status: z.enum([
						"complete",
						"never",
						"running",
						"partial",
						"failed",
						"stale",
						"unknown",
					]),
				}),
			})
			.optional(),
	})
	.catchall(z.unknown());

const MediaFolderSchema = z.object({ id: z.string(), name: z.string() });

const MediaUsageDetailsSchema = z.object({
	items: z.array(
		z
			.object({
				collection: z.string(),
				contentId: z.string(),
				title: z.string().nullable(),
				slug: z.string().nullable(),
				locale: z.string().nullable(),
				status: z.string().nullable(),
				scheduledAt: z.string().nullable(),
				deletedAt: z.string().nullable(),
				sources: z.array(
					z.object({
						variant: z.enum(["columns", "draft_overlay"]),
						occurrences: z.array(
							z.object({
								fieldSlug: z.string(),
								fieldPath: z.string(),
								occurrenceIndex: z.number().int().nonnegative(),
								referenceType: z.enum([
									"image_field",
									"file_field",
									"portable_text_image",
									"unknown",
								]),
							}),
						),
					}),
				),
			})
			.catchall(z.unknown()),
	),
	nextCursor: z.string().optional(),
	siteSettings: z.array(z.object({ setting: z.string() })),
	coverage: z.object({
		scope: z.literal("all_content_collections"),
		status: z.string(),
	}),
});

const MediaUsageDetailsResponseSchema = z
	.object({
		data: MediaUsageDetailsSchema.optional(),
		items: MediaUsageDetailsSchema.shape.items.optional(),
	})
	.catchall(z.unknown());

const MediaProviderSchema = z
	.object({
		id: z.string(),
		label: z.string().optional(),
		enabled: z.boolean().optional(),
		kind: z.string().optional(),
	})
	.catchall(z.unknown());

const MediaProviderItemSchema = z
	.object({
		id: z.string(),
		previewUrl: z.string().optional(),
		filename: z.string().optional(),
		mimeType: z.string().optional(),
		width: z.number().int().optional(),
		height: z.number().int().optional(),
		alt: z.string().nullable().optional(),
	})
	.catchall(z.unknown());

const SearchHitSchema = z
	.object({
		collection: z.string(),
		id: z.string(),
		title: z.string().optional(),
		excerpt: z.string().optional(),
		score: z.number().optional(),
		locale: z.string().nullable().optional(),
	})
	.catchall(z.unknown());

const CollectionDeletionItemSchema = z.object({
	collectionId: z.string(),
	collectionSlug: z.string(),
	state: z.enum(["pending", "retry", "leased", "failed"]),
	phase: z.enum([
		"fence",
		"registry",
		"table",
		"work",
		"sources",
		"status",
		"finalize",
	]),
	attemptCount: z.number().int().min(0),
	nextAttemptAt: z.string(),
	leaseExpiresAt: z.string().nullable(),
	lastErrorCode: z.string().nullable(),
	updatedAt: z.string(),
});

const CollectionDeletionListResponseSchema = z.object({
	success: z.literal(true),
	data: z.object({
		items: z.array(CollectionDeletionItemSchema).max(100),
		nextCursor: z.string().optional(),
	}),
});

const mediaFolderId = z.string().min(1).max(64);

const mediaFolderName = z.string().refine((name) => {
	const length = name.trim().length;
	return length >= 1 && length <= 200;
});

export const CMS_PROXY_MEDIA_SCHEMAS = {
	media_list: {
		input: z.object({
			mimeType: z
				.string()
				.max(200)
				.optional()
				.describe("Filter by MIME type prefix (e.g. 'image/')"),
			folderId: z
				.string()
				.min(1)
				.max(64)
				.optional()
				.describe("Media folder ID, or 'unfiled' for the Main library"),
			includeUsage: z
				.boolean()
				.optional()
				.describe("Include usage count and index coverage on each item"),
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().min(1).max(2048).optional(),
		}),
		output: ListResponseSchema(MediaItemSchema),
	},
	list_media_folders: {
		input: z.object({
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().min(1).optional(),
			q: z.string().trim().min(1).max(200).optional(),
		}),
		output: ListResponseSchema(MediaFolderSchema),
	},
	get_media_folder: {
		input: z.object({ id: mediaFolderId }),
		output: GetResponseSchema(MediaFolderSchema),
	},
	create_media_folder: {
		input: z.object({ name: mediaFolderName }),
		output: GetResponseSchema(MediaFolderSchema),
	},
	rename_media_folder: {
		input: z.object({ id: mediaFolderId, name: mediaFolderName }),
		output: GetResponseSchema(MediaFolderSchema),
	},
	delete_media_folder: {
		input: z.object({ id: mediaFolderId }),
	},
	media_create: {
		input: z.object({
			filename: z.string().describe("Original filename"),
			mimeType: z.string().describe("MIME type"),
			storageKey: z.string().describe("Storage key the file was uploaded to"),
			size: z.number().int().optional(),
			width: z.number().int().optional(),
			height: z.number().int().optional(),
			contentHash: z.string().optional(),
			blurhash: z.string().optional(),
			dominantColor: z.string().optional(),
		}),
	},
	media_get: {
		input: z.object({
			id: z.string().describe("Media item ID"),
			includeUsage: z.boolean().optional(),
		}),
		output: GetResponseSchema(MediaItemSchema),
	},
	get_media_usage: {
		input: z.object({
			id: z.string().min(1).describe("Media item ID"),
			limit: z.number().int().min(1).max(100).optional(),
			cursor: z.string().min(1).max(2048).optional(),
		}),
		output: MediaUsageDetailsResponseSchema,
	},
	get_media_usage_activation: {
		input: z.object({}).strict(),
	},
	activate_media_usage: {
		input: z.object({ writersDrained: z.literal(true) }).strict(),
	},
	get_media_usage_progress: {
		input: z.object({}),
	},
	list_collection_deletions: {
		input: z
			.object({
				state: z.enum(["pending", "retry", "leased", "failed"]).optional(),
				limit: z.number().int().min(1).max(100).optional(),
				cursor: z.string().min(1).max(2048).optional(),
			})
			.strict(),
		output: CollectionDeletionListResponseSchema,
	},
	advance_media_usage_index: {
		input: z.object({}).strict(),
	},
	repair_media_usage: {
		input: z.discriminatedUnion("scope", [
			z
				.object({ scope: z.literal("collection"), collection: blockSlug })
				.strict(),
			z.object({ scope: z.literal("all") }).strict(),
		]),
	},
	media_update: {
		input: z.object({
			id: z.string().describe("Media item ID"),
			alt: z.string().optional(),
			caption: z.string().optional(),
			width: z.number().int().optional(),
			height: z.number().int().optional(),
			folderId: mediaFolderId.nullable().optional(),
		}),
	},
	media_delete: {
		input: z.object({
			id: z.string().describe("Media item ID"),
		}),
	},
	media_upload: {
		input: z
			.object({
				filename: z
					.string()
					.min(1)
					.describe("Original filename — informs MIME detection + display"),
				mimeType: z.string().min(1).describe("Content type, e.g. image/png"),
				dataBase64: z.string().min(1).describe("Base64-encoded file bytes"),
				alt: z
					.string()
					.optional()
					.describe("Accessibility alt text (recommended for images)"),
				caption: z.string().optional().describe("Caption / description"),
			})
			.strict(),
	},
	media_search: {
		input: z.object({
			q: z
				.string()
				.max(200)
				.optional()
				.describe("Native Emdash media search query"),
			query: z
				.string()
				.max(200)
				.optional()
				.describe("Alias for q when calling the Site Builder MCP tool"),
			mimeType: z
				.string()
				.max(200)
				.optional()
				.describe("MIME prefix filter, e.g. 'image/'"),
			limit: z
				.number()
				.int()
				.positive()
				.max(100)
				.optional()
				.describe("Max items returned by native Emdash media search"),
			cursor: z
				.string()
				.min(1)
				.max(2048)
				.optional()
				.describe("Pagination cursor"),
		}),
		output: z
			.object({
				items: z.array(MediaItemSchema).optional(),
				q: z.string().optional(),
				query: z.string().optional(),
				nextCursor: z.string().nullable().optional(),
				data: z
					.object({ items: z.array(MediaItemSchema).optional() })
					.catchall(z.unknown())
					.optional(),
			})
			.catchall(z.unknown()),
	},
	media_providers_list: {
		input: z.object({}),
		output: ListResponseSchema(MediaProviderSchema),
	},
	media_providers_browse: {
		input: z.object({
			providerId: z.string().describe("Provider ID, e.g. 'unsplash'"),
			query: z
				.string()
				.max(200)
				.optional()
				.describe("Search text (provider-defined search semantics)"),
			mimeType: z.string().max(200).optional().describe("MIME prefix filter"),
			limit: z.number().int().positive().max(100).optional(),
			cursor: z.string().min(1).max(2048).optional(),
		}),
		output: ListResponseSchema(MediaProviderItemSchema),
	},
	media_to_field_value: {
		input: z.object({
			mediaId: z.string().optional().describe("Local media item ID (mode 1)"),
			providerId: z
				.string()
				.optional()
				.describe("External provider ID (mode 2)"),
			providerItemId: z
				.string()
				.optional()
				.describe("Provider's item ID (mode 2)"),
			previewUrl: z
				.string()
				.optional()
				.describe("Provider preview URL (mode 2)"),
			filename: z.string().optional(),
			mimeType: z.string().optional(),
			width: z.number().int().optional(),
			height: z.number().int().optional(),
			alt: z.string().optional(),
		}),
		output: z
			.object({
				provider: z.string(),
				id: z.union([z.string(), z.number()]).optional(),
				src: z.string().optional(),
				filename: z.string().optional(),
				mimeType: z.string().optional(),
				width: z.number().int().nullable().optional(),
				height: z.number().int().nullable().optional(),
				alt: z.string().nullable().optional(),
				caption: z.string().nullable().optional(),
				meta: z.record(z.string(), z.unknown()).optional(),
			})
			.catchall(z.unknown()),
	},
	search: {
		input: z.object({
			query: z.string().describe("Search query text"),
			collections: z
				.array(z.string())
				.optional()
				.describe("Limit to specific collection slugs"),
			locale: z.string().optional(),
			limit: z.number().int().min(1).max(50).optional(),
		}),
		output: ListResponseSchema(SearchHitSchema),
	},
	configure_search: {
		input: z.fromJSONSchema(searchEnableBody.toJSONSchema()),
	},
} as const;
