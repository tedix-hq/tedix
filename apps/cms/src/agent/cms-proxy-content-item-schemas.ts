import * as z from "zod";

// These shapes describe the upstream Emdash payload. Tenant fields and extra
// response properties remain permissive because they vary by site.
export const ContentItemSchema = z
	.object({
		id: z.string(),
		slug: z.string().nullable().optional(),
		status: z.string().optional(),
		locale: z.string().nullable().optional(),
		data: z.record(z.string(), z.unknown()).optional(),
		seo: z.record(z.string(), z.unknown()).nullable().optional(),
		publishedAt: z.string().nullable().optional(),
		createdAt: z.string().optional(),
		updatedAt: z.string().optional(),
		_rev: z.string().optional(),
	})
	.catchall(z.unknown());

export const ContentAuthorSchema = z
	.object({
		id: z.string(),
		name: z.string().nullable().optional(),
		email: z.string().nullable().optional(),
		avatarUrl: z.string().nullable().optional(),
		filterableByAuthorId: z.boolean().optional(),
		filterableBylineId: z.boolean().optional(),
		bylineId: z.string().optional(),
		source: z.string().optional(),
	})
	.catchall(z.unknown());

export const RevisionSchema = z
	.object({
		id: z.string(),
		contentId: z.string().optional(),
		collection: z.string().optional(),
		revision: z.number().int().optional(),
		createdAt: z.string().optional(),
		createdBy: z.string().nullable().optional(),
		summary: z.string().nullable().optional(),
	})
	.catchall(z.unknown());

export const ContentCreateResponseSchema = z
	.object({
		id: z.string(),
		data: ContentItemSchema,
		item: ContentItemSchema,
		_rev: z.string().optional(),
	})
	.catchall(z.unknown());

export const ContentCompareResponseSchema = z
	.object({
		hasChanges: z.boolean().optional(),
		hasDraft: z.boolean().optional(),
		hasPublished: z.boolean().optional(),
		published: ContentItemSchema.nullable().optional(),
		draft: ContentItemSchema.nullable().optional(),
		diff: z.record(z.string(), z.unknown()).optional(),
		data: z.record(z.string(), z.unknown()).optional(),
	})
	.catchall(z.unknown());

export const ContentTranslationsResponseSchema = z
	.object({
		translations: z
			.array(
				z
					.object({
						locale: z.string(),
						id: z.string(),
						slug: z.string().optional(),
						status: z.string().optional(),
					})
					.catchall(z.unknown()),
			)
			.optional(),
		items: z.array(ContentItemSchema).optional(),
		data: z.record(z.string(), z.unknown()).optional(),
	})
	.catchall(z.unknown());
