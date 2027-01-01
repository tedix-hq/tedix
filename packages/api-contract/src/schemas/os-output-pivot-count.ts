import * as z from "zod";
import { OsSheetCellSchema } from "@tedix/api-contract/schemas/os-output-workbook";
import {
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";

export const PivotCountSelectionSchema = z.object({
	sheetId: z.string().min(1).max(80).describe("ID of the pivot tab"),
	row: z
		.number()
		.int()
		.min(0)
		.max(OS_SHEET_MAX_ROWS - 1)
		.describe("Zero-based pivot row, excluding the column headings"),
	column: z
		.number()
		.int()
		.min(1)
		.max(OS_SHEET_MAX_COLUMNS - 1)
		.describe("Zero-based pivot column (0 is the row label)"),
	offset: z
		.number()
		.int()
		.min(0)
		.max(OS_SHEET_MAX_ROWS)
		.default(0)
		.describe("Use nextOffset to read the next page of contributing rows"),
});

export const PivotCountReadSchema = PivotCountSelectionSchema.extend({
	revision: z
		.number()
		.int()
		.positive()
		.optional()
		.describe(
			"Saved workbook revision. Use the returned revision on later pages.",
		),
});

export const PivotCountRowsSchema = z.object({
	revision: z.number().int().positive(),
	count: z.number().int().nonnegative(),
	rowLabel: z.string(),
	columnLabel: z.string(),
	sourceSheetId: z.string(),
	sourceSheetName: z.string(),
	sourceRange: z.string(),
	columns: z.array(z.object({ label: z.string(), address: z.string() })),
	rows: z.array(
		z.object({
			rowNumber: z.number().int().positive(),
			values: z.array(OsSheetCellSchema),
		}),
	),
	nextOffset: z.number().int().positive().nullable(),
});

export type PivotCountSelection = z.infer<typeof PivotCountSelectionSchema>;
export type PivotCountRead = z.infer<typeof PivotCountReadSchema>;
