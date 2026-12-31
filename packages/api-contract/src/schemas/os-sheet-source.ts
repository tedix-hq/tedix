import * as z from "zod";
import {
	SHEET_SOURCE_MAX_LINE,
	SHEET_SOURCE_MAX_PAGE,
	workbookSourceRange,
} from "../utils/sheet-source";

const lineNumber = z.number().int().min(1).max(SHEET_SOURCE_MAX_LINE);

export const SheetSourceLocatorSchema = z.discriminatedUnion("kind", [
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
