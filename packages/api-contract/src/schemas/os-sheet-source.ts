import * as z from "zod";
import {
	photoAreaFits,
	SHEET_SOURCE_MAX_LINE,
	SHEET_SOURCE_MAX_PAGE,
	workbookSourceRange,
} from "../utils/sheet-source";

const lineNumber = z.number().int().min(1).max(SHEET_SOURCE_MAX_LINE);
const imageOffset = z.number().int().min(0).max(99);
const imageExtent = z.number().int().min(1).max(100);

export const SheetPhotoLocatorSchema = z
	.object({
		kind: z.literal("image"),
		x: imageOffset.describe(
			"Left edge as a whole percentage of the photo width",
		),
		y: imageOffset.describe(
			"Top edge as a whole percentage of the photo height",
		),
		width: imageExtent.describe(
			"Width as a whole percentage of the photo width",
		),
		height: imageExtent.describe(
			"Height as a whole percentage of the photo height",
		),
	})
	.refine(photoAreaFits, "The selected area must fit inside the photo");

export type SheetPhotoLocator = z.infer<typeof SheetPhotoLocatorSchema>;

export const SheetSourceLocatorSchema = z.discriminatedUnion("kind", [
	SheetPhotoLocatorSchema,
	z.object({
		kind: z.literal("pdf"),
		page: z.number().int().min(1).max(SHEET_SOURCE_MAX_PAGE),
	}),
	z.object({
		kind: z.literal("workbook"),
		sheet: z.string().min(1).max(31),
		range: z
			.string()
			.max(24)
			.refine(workbookSourceRange, "Use a cell or A1 range"),
	}),
	z
		.object({
			kind: z.literal("text"),
			firstLine: lineNumber,
			lastLine: lineNumber,
		})
		.refine(
			({ firstLine, lastLine }) => lastLine >= firstLine,
			"Use lines in reading order",
		),
]);

export const SheetCellSourceSchema = z.object({
	outputId: z.uuid().describe("Output ID of the original uploaded file"),
	revision: z
		.number()
		.int()
		.positive()
		.describe("Exact saved version of the original"),
	locator: SheetSourceLocatorSchema,
});

export type SheetCellSource = z.infer<typeof SheetCellSourceSchema>;
export type SheetSourceLocator = z.infer<typeof SheetSourceLocatorSchema>;
