import * as z from "zod";

/** Lists expose a single success/data/items envelope, including normalized menu lists. */
export const ListResponseSchema = <T extends z.ZodType>(item: T) =>
	z.object({
		success: z.literal(true),
		data: z
			.object({
				items: z.array(item),
				nextCursor: z.string().nullable().optional(),
			})
			.catchall(z.unknown()),
	});

export const TranslationsResponseSchema = <T extends z.ZodType>(item: T) =>
	z
		.object({
			data: z
				.object({
					translationGroup: z.string().nullable(),
					translations: z.array(item),
				})
				.catchall(z.unknown())
				.optional(),
			translationGroup: z.string().nullable().optional(),
			translations: z.array(item).optional(),
		})
		.catchall(z.unknown());

/** Select the actual native handler shape when registering each tool. */
export const GetResponseSchema = <T extends z.ZodType>(
	item: T,
	wrapped = true,
) =>
	z.object({
		success: z.literal(true),
		data: wrapped
			? z.object({ item, _rev: z.string().optional() }).catchall(z.unknown())
			: item,
	});

export const CmsLocaleSchema = z
	.string()
	.regex(/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/i);

export const blockSlug = z
	.string()
	.min(1)
	.max(63)
	.regex(/^[a-z][a-z0-9_]*$/);
