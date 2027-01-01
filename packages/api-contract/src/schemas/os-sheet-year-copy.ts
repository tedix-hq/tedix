import * as z from "zod";

export const SheetYearCopyPlanSchema = z
	.object({
		fromYear: z.number().int().min(1900).max(9997),
		toYear: z.number().int().min(1901).max(9998),
		alignment: z.enum(["date", "weekday"]),
		links: z
			.enum(["keep", "remove"])
			.describe("How to handle external cell links"),
		calendarFilters: z.enum(["keep", "remove"]),
		tabs: z
			.array(
				z.object({
					id: z.string().min(1).max(80),
					clear: z
						.string()
						.max(2_000)
						.describe(
							"Comma-separated A1 ranges of literal inputs to clear on this tab",
						),
					balances: z
						.string()
						.max(2_000)
						.describe(
							"Comma-separated closing=opening cell pairs, e.g. C12=B2 or Summary!C12=B2. Opening cells are on this tab.",
						),
				}),
			)
			.max(32),
	})
	.refine(({ fromYear, toYear }) => toYear > fromYear, {
		path: ["toYear"],
		message: "The new year must be later than the old year.",
	});

export const SheetYearCopyPreviewSchema = z.object({
	revisionId: z.uuid(),
	cleared: z.number(),
	datesMoved: z.number(),
	balances: z.array(
		z.object({ from: z.string(), to: z.string(), amount: z.number() }),
	),
	review: z.array(
		z.object({
			kind: z.enum(["link", "filter", "reference", "date"]),
			location: z.string(),
			detail: z.string(),
			removed: z.boolean().optional(),
		}),
	),
});

export const ConfirmSheetYearCopySchema = z.object({
	plan: SheetYearCopyPlanSchema,
	revisionId: z.uuid(),
});

export type SheetYearCopyPlan = z.infer<typeof SheetYearCopyPlanSchema>;
export type SheetYearCopyPreview = z.infer<typeof SheetYearCopyPreviewSchema>;
