import * as z from "zod";

export const COMPLETED_WORK_ARCHIVE_LIMIT = 300;

export const SetCompletedWorkArchiveInputSchema = z.strictObject({
	archived: z.boolean(),
	items: z
		.array(
			z.strictObject({
				id: z.uuid().transform((id) => id.toLowerCase()),
				version: z.int().positive(),
				archivedAt: z.iso.datetime().nullable(),
			}),
		)
		.min(1)
		.max(COMPLETED_WORK_ARCHIVE_LIMIT)
		.refine(
			(items) => new Set(items.map(({ id }) => id)).size === items.length,
			"Select each task once",
		),
});

export const SetCompletedWorkArchiveResultSchema = z.object({
	changed: z.int().positive(),
});
