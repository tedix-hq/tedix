import * as z from "zod";
import {
	OS_SHEET_CELL_MAX_LENGTH,
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
	SHEET_RECOVERY_MAX_CELLS,
} from "../utils/os-output-limits";
import {
	choicesFitExcel,
	SHEET_CHOICE_PATTERN,
} from "@tedix/api-contract/utils/sheet-choice-lists";
import {
	OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS,
	OS_OUTPUT_MAX_IMAGES,
} from "../utils/os-output-assets";
import { WORKBOOK_LINK_MAX_LENGTH } from "../utils/workbook-links";
import { parseWorkbookRange } from "../utils/os-workbook-pivot";
import {
	workbookBorderSides,
	workbookBorderStyles,
} from "../utils/workbook-borders";
import { OsLocaleSchema } from "./user-settings";
import { SheetCellSourceSchema } from "./os-sheet-source";

export const OsSheetCellSchema = z.union([
	z.string().max(OS_SHEET_CELL_MAX_LENGTH),
	z.number(),
	z.boolean(),
	z.null(),
]);

export const SheetHistoryCellSchema = z.strictObject({
	sheetId: z.string().min(1).max(200),
	row: z
		.number()
		.int()
		.nonnegative()
		.max(OS_SHEET_MAX_ROWS - 1),
	column: z
		.number()
		.int()
		.nonnegative()
		.max(OS_SHEET_MAX_COLUMNS - 1),
});
export type SheetHistoryCell = z.infer<typeof SheetHistoryCellSchema>;

export const SheetHistoryRangeSchema = z
	.strictObject({
		sheetId: SheetHistoryCellSchema.shape.sheetId,
		rowStart: SheetHistoryCellSchema.shape.row,
		rowEnd: SheetHistoryCellSchema.shape.row,
		columnStart: SheetHistoryCellSchema.shape.column,
		columnEnd: SheetHistoryCellSchema.shape.column,
	})
	.refine(
		({ rowStart, rowEnd, columnStart, columnEnd }) =>
			rowEnd >= rowStart &&
			columnEnd >= columnStart &&
			(rowEnd - rowStart + 1) * (columnEnd - columnStart + 1) <=
				SHEET_RECOVERY_MAX_CELLS,
		`Select a rectangle of up to ${SHEET_RECOVERY_MAX_CELLS} cells.`,
	);
export type SheetHistoryRange = z.infer<typeof SheetHistoryRangeSchema>;

export const SheetRangeRecoverySchema = z.strictObject({
	revision: z
		.number()
		.int()
		.positive()
		.describe("Earlier saved version number"),
	range: SheetHistoryRangeSchema.describe(
		"Tab ID and inclusive zero-based bounds",
	),
});
export type SheetRangeRecovery = z.infer<typeof SheetRangeRecoverySchema>;

const WorkbookBorderSchema = z.object({
	style: z.enum(workbookBorderStyles),
	color: z
		.string()
		.regex(/^#[0-9a-f]{6}$/i)
		.optional(),
});

export const WorkbookFontNameSchema = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[^\x00-\x1f\x7f]+$/u);

export const OsWorkbookCellFormatSchema = z.object({
	fontFamily: WorkbookFontNameSchema.optional().describe(
		"Cell font family name",
	),
	borders: z
		.partialRecord(z.enum(workbookBorderSides), WorkbookBorderSchema)
		.optional()
		.describe("Borders on individual cell edges"),
	fontSize: z
		.number()
		.int()
		.min(6)
		.max(96)
		.optional()
		.describe("Cell font size in CSS pixels; omitted for the sheet default"),
	bold: z
		.boolean()
		.optional()
		.describe("Bold override; omitted for normal weight"),
	italic: z
		.boolean()
		.optional()
		.describe("Italic override; omitted for roman text"),
	underline: z
		.boolean()
		.optional()
		.describe("Underline override; omitted when off"),
	strike: z.boolean().optional().describe("Strike override; omitted when off"),
	textColor: z
		.string()
		.max(32)
		.optional()
		.describe("Text color override; omitted for the theme default"),
	fillColor: z
		.string()
		.max(32)
		.optional()
		.describe("Cell fill override; omitted for a transparent cell"),
	horizontalAlign: z
		.enum(["left", "center", "right"])
		.optional()
		.describe(
			"Horizontal alignment override; omitted for type-aware alignment",
		),
	wrap: z
		.boolean()
		.optional()
		.describe("Text wrapping override; omitted when wrapping is off"),
	numberFormat: z
		.enum([
			"automatic",
			"number",
			"integer",
			"text",
			"datetime",
			"currency",
			"percent",
			"scientific",
			"date",
			"time",
			"duration",
		])
		.optional()
		.describe("Number presentation override; omitted for automatic formatting"),
	decimals: z.number().int().min(0).max(15).optional(),
	currency: z
		.string()
		.regex(/^[A-Z]{3}$/)
		.optional(),
});

export const OsWorkbookCellSchema = z.object({
	/** User-authored literal or formula beginning with `=`. */
	input: z.string().max(OS_SHEET_CELL_MAX_LENGTH).default(""),
	/** Deterministic cached display value; recalculated by editors after writes. */
	value: OsSheetCellSchema.default(null),
	source: SheetCellSourceSchema.optional().describe(
		"Reference to an original file version; opening it requires the reader's own access.",
	),
	link: z
		.string()
		.max(WORKBOOK_LINK_MAX_LENGTH)
		.nullable()
		.optional()
		.describe(
			"Explicit cell link. A null value removes automatic linking for this cell.",
		),
	formulaLink: z
		.string()
		.max(WORKBOOK_LINK_MAX_LENGTH)
		.optional()
		.describe("Cached destination of a HYPERLINK formula."),
	valueFormat: z
		.enum(["date", "datetime", "duration"])
		.optional()
		.describe(
			"Cached format inferred from a formula's result; recalculated with the value",
		),
	format: OsWorkbookCellFormatSchema.optional().describe(
		"Cell-local visual formatting; omitted when the workbook defaults apply",
	),
	exportColumnSpan: z
		.number()
		.int()
		.min(2)
		.max(OS_SHEET_MAX_COLUMNS)
		.optional()
		.describe(
			"Width of an imported Excel merge, restored on export if the covered cells are empty",
		),
	exportRowSpan: z
		.number()
		.int()
		.min(2)
		.max(OS_SHEET_MAX_ROWS)
		.optional()
		.describe("Height of an imported Excel merge; omitted for a one-row merge"),
});

export const OsWorkbookColumnSchema = z.object({
	id: z.string().min(1).max(80),
	label: z.string().min(1).max(200),
	gridLabel: z
		.boolean()
		.optional()
		.describe(
			"True for an automatic grid letter; false for an explicitly named column",
		),
	width: z.number().int().min(36).max(640).default(120),
	dateValidation: z
		.enum(["allRows", "afterHeader"])
		.optional()
		.describe(
			"Validate dates in this column. afterHeader exempts row 1; omit for ordinary cells.",
		),
});

export const OsChartOptionsSchema = z.object({
	type: z.enum(["line", "area", "pie", "stackedBar", "column"]),
	title: z.string().max(200).default(""),
	xAxisTitle: z.string().max(100).default(""),
	yAxisTitle: z.string().max(100).default(""),
	legend: z.boolean().default(true),
	smooth: z.boolean().default(false),
	showValues: z.boolean().optional(),
});

export const OsWorkbookChartSchema = OsChartOptionsSchema.extend({
	id: z.string().min(1).max(80),
	range: z.string().min(1).max(8_192),
	seriesNames: z
		.array(z.string().max(200).nullable())
		.max(OS_SHEET_MAX_COLUMNS)
		.optional(),
	firstRowHeaders: z.boolean().default(false),
	firstColLabels: z.boolean().default(true),
	x: z.number().int().min(0).max(2_000_000).default(0),
	y: z.number().int().min(0).max(2_000_000).default(0),
	width: z.number().int().min(240).max(1_600).default(520),
	height: z.number().int().min(160).max(1_200).default(320),
});

export type OsChartOptions = z.infer<typeof OsChartOptionsSchema>;

export const OsWorkbookPivotSchema = z.object({
	sourceSheetId: z.string().min(1).max(80),
	sourceRange: z.string().min(1).max(8_192),
	firstRowHeaders: z.boolean().optional(),
	fieldKey: z
		.literal("columnId")
		.optional()
		.describe("Omitted for legacy field names"),
	rowField: z.string().min(1).max(200),
	columnField: z.string().max(200).default(""),
	valueField: z.string().min(1).max(200),
	aggregate: z.enum(["sum", "count", "average", "min", "max"]).default("sum"),
	showRowTotals: z.boolean().default(true),
	showColumnTotals: z.boolean().default(true),
	allowMixedCurrencyTotals: z
		.literal(true)
		.optional()
		.describe("Allow totals across currencies without converting amounts"),
	filterField: z.string().max(200).default(""),
	filterValues: z.array(z.string().max(200)).max(500).default([]),
});

export const OsWorkbookColorRuleSchema = z
	.object({
		id: z.string().min(1).max(80),
		range: z
			.string()
			.min(1)
			.max(40)
			.describe("The cells it covers, such as C2:C40"),
		when: z.enum([
			"greaterThan",
			"greaterOrEqual",
			"lessThan",
			"lessOrEqual",
			"between",
			"equal",
			"notEqual",
			"contains",
			"beforeToday",
			"empty",
			"notEmpty",
			"repeated",
		]),
		value: z
			.string()
			.max(200)
			.optional()
			.describe(
				"What a cell is compared with: a number such as 0.5, a date such as 2026-12-31, or text. Omitted for beforeToday, empty, notEmpty and repeated",
			),
		value2: z
			.string()
			.max(200)
			.optional()
			.describe("The upper end for between"),
		compareColumn: z
			.number()
			.int()
			.min(0)
			.max(OS_SHEET_MAX_COLUMNS - 1)
			.optional()
			.describe(
				"For repeated, optionally match the value in this second column on the same row. A is 0. Use a single-column range.",
			),
		textColor: z
			.string()
			.regex(/^#[0-9a-f]{6}$/i)
			.optional(),
		fillColor: z
			.string()
			.regex(/^#[0-9a-f]{6}$/i)
			.optional(),
		bold: z.boolean().optional(),
	})
	.refine((rule) => {
		if (rule.when !== "repeated") return rule.compareColumn === undefined;
		const range = parseWorkbookRange(rule.range);
		return (
			range &&
			range.columnStart === range.columnEnd &&
			range.columnStart !== rule.compareColumn
		);
	}, "Repeated values need a single-column range and, optionally, a different second column.");

export const OsWorkbookRangeSchema = z
	.object({
		rowStart: z
			.number()
			.int()
			.min(0)
			.max(OS_SHEET_MAX_ROWS - 1),
		rowEnd: z
			.number()
			.int()
			.min(0)
			.max(OS_SHEET_MAX_ROWS - 1),
		columnStart: z
			.number()
			.int()
			.min(0)
			.max(OS_SHEET_MAX_COLUMNS - 1),
		columnEnd: z
			.number()
			.int()
			.min(0)
			.max(OS_SHEET_MAX_COLUMNS - 1),
	})
	.refine(
		(range) =>
			range.rowStart <= range.rowEnd && range.columnStart <= range.columnEnd,
		{
			message: "The end of the list must be at or after its start.",
		},
	);

export const OsWorkbookChoicesSchema = z
	.array(z.string().min(1).max(255).regex(SHEET_CHOICE_PATTERN))
	.min(1)
	.max(100)
	.refine(choicesFitExcel, {
		message: "Choices must fit in 255 characters including separators.",
	})
	.describe(
		"1 to 100 typed choices, without commas, quotes, line breaks or formulas; at most 255 characters including separators",
	);

export const OsWorkbookChoiceListSchema = z.object({
	range: OsWorkbookRangeSchema,
	choices: OsWorkbookChoicesSchema,
});

export const OsWorkbookChoiceEditSchema = OsWorkbookChoiceListSchema.extend({
	choices: OsWorkbookChoicesSchema.nullable().describe(
		"Pass null to remove lists from this range",
	),
});

export const OsSheetVisibilityEditSchema = z.discriminatedUnion("axis", [
	z.object({
		axis: z.literal("sheet"),
		sheetId: z.string().min(1).max(80),
		hidden: z.boolean(),
	}),
	...(["row", "column"] as const).map((axis) => {
		const max = (axis === "row" ? OS_SHEET_MAX_ROWS : OS_SHEET_MAX_COLUMNS) - 1;
		return z.object({
			axis: z.literal(axis),
			sheetId: z.string().min(1).max(80),
			hidden: z.boolean(),
			start: z.number().int().min(0).max(max),
			end: z.number().int().min(0).max(max),
		});
	}),
]);

export type OsSheetVisibilityEdit = z.infer<typeof OsSheetVisibilityEditSchema>;

export const osSheetRangeEditFields = {
	startRow: z.number().int().nonnegative(),
	startColumn: z.number().int().nonnegative(),
	cells: z
		.array(z.array(OsSheetCellSchema).min(1).max(OS_SHEET_MAX_COLUMNS))
		.max(200),
	choiceList: OsWorkbookChoiceEditSchema.optional().describe(
		"Set or clear a list of choices in the active sheet. Can be sent without cells.",
	),
};

export const OsWorkbookPictureSchema = z.object({
	src: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.regex(
			/^(?:tedix-asset:[a-f0-9]{64}$|data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$)/,
		),
	alt: z.string().max(2_000).optional(),
	row: z
		.number()
		.int()
		.min(0)
		.max(OS_SHEET_MAX_ROWS - 1),
	column: z
		.number()
		.int()
		.min(0)
		.max(OS_SHEET_MAX_COLUMNS - 1),
	rowOffset: z.number().min(0).max(10_000),
	columnOffset: z.number().min(0).max(10_000),
	width: z.number().positive().max(10_000),
	height: z.number().positive().max(10_000),
});
export type OsWorkbookPicture = z.infer<typeof OsWorkbookPictureSchema>;

/**
 * A short pattern keeps the published save operation under its size limit;
 * the spelled-out calendar pattern would appear once per date.
 */
const WorkbookFilterDaySchema = z
	.string()
	.regex(/^\d{4}-\d\d-\d\d$/)
	.refine(
		(day) => day >= "1900-01-01" && z.iso.date().safeParse(day).success,
		"Use a real date from 1900-01-01 on, as YYYY-MM-DD",
	);

export const OsWorkbookSheetSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().min(1).max(120),
	hidden: z.enum(["hidden", "veryHidden"]).optional(),
	hiddenRows: z
		.array(
			z
				.number()
				.int()
				.min(0)
				.max(OS_SHEET_MAX_ROWS - 1),
		)
		.max(OS_SHEET_MAX_ROWS)
		.optional(),
	hiddenColumns: z
		.array(
			z
				.number()
				.int()
				.min(0)
				.max(OS_SHEET_MAX_COLUMNS - 1),
		)
		.max(OS_SHEET_MAX_COLUMNS)
		.optional(),
	columns: z.array(OsWorkbookColumnSchema).min(1).max(OS_SHEET_MAX_COLUMNS),
	// A different layout makes cell coordinates from an earlier revision unsafe.
	rowLayoutId: z.uuid().optional(),
	rows: z
		.array(z.array(OsWorkbookCellSchema.nullable()).max(OS_SHEET_MAX_COLUMNS))
		.max(OS_SHEET_MAX_ROWS),
	charts: z.array(OsWorkbookChartSchema).max(100).optional(),
	pictures: z
		.array(OsWorkbookPictureSchema)
		.max(OS_OUTPUT_MAX_IMAGES)
		.optional(),
	choiceLists: z
		.array(OsWorkbookChoiceListSchema)
		.optional()
		.describe(
			"Typed lists for zero-based, inclusive cell ranges. A later list takes precedence where ranges overlap.",
		),
	pivot: OsWorkbookPivotSchema.optional(),
	rowHeights: z
		.array(z.number().int().min(20).max(600))
		.max(OS_SHEET_MAX_ROWS)
		.optional(),
	colorRules: z
		.array(OsWorkbookColorRuleSchema)
		.max(100)
		.optional()
		.describe(
			"Rules that color cells by their value, on top of the cells' own format. Where two match, the first wins",
		),
	frozenRows: z.number().int().min(0).max(OS_SHEET_MAX_ROWS).default(0),
	frozenColumns: z.number().int().min(0).max(OS_SHEET_MAX_COLUMNS).default(0),
	filter: z
		.preprocess(
			// A filter saved by an earlier editor (header row and hidden values)
			// becomes the current shape, showing every row.
			(value) =>
				value && typeof value === "object" && "headerRow" in value
					? {
							row: (value as { headerRow: number }).headerRow,
							endRow: OS_SHEET_MAX_ROWS - 1,
							columns: [],
							criteria: {},
							rowOrder: [],
							sort: null,
						}
					: value,
			z.object({
				row: z
					.number()
					.int()
					.min(-1)
					.max(OS_SHEET_MAX_ROWS)
					.describe(
						"The zero-based grid header row, or -1 for column labels above the grid",
					),
				endRow: z
					.number()
					.int()
					.min(0)
					.max(OS_SHEET_MAX_ROWS)
					.describe("The table's last row"),
				columns: z
					.array(z.number().int().min(0).max(OS_SHEET_MAX_COLUMNS))
					.max(OS_SHEET_MAX_COLUMNS)
					.describe("The columns the filter covers; empty for every column"),
				criteria: z
					.record(z.string(), z.array(z.string().max(8_194)).max(500))
					.describe(
						"Per column (by position), the value tokens that show: n:12, s:text, b:1, e:#N/A, z: for blank, x:__none__ for none. A column without an entry shows everything",
					),
				conditions: z
					.record(
						z
							.string()
							.regex(/^(0|[1-9]\d{0,2})$/)
							.refine((key) => Number(key) < OS_SHEET_MAX_COLUMNS),
						z.discriminatedUnion("kind", [
							z.object({
								kind: z.literal("dateBefore"),
								day: WorkbookFilterDaySchema,
							}),
							z.object({
								kind: z.literal("dateMonth"),
								month: z
									.string()
									.regex(/^\d{4}-(0[1-9]|1[0-2])$/)
									.refine((month) => month >= "1900-01")
									.describe("Calendar month in YYYY-MM format"),
							}),
							z
								.object({
									kind: z.literal("dateRange"),
									start: WorkbookFilterDaySchema,
									end: WorkbookFilterDaySchema,
								})
								.refine(({ start, end }) => start <= end, {
									path: ["end"],
									message: "End date must be on or after the start date",
								}),
							z.object({
								kind: z.literal("openBalance"),
								paidColumn: z
									.number()
									.int()
									.min(0)
									.lt(OS_SHEET_MAX_COLUMNS)
									.optional(),
							}),
						]),
					)
					.optional()
					.describe(
						"Per column: dates before a day, in a calendar month, or in an inclusive date range (unknown dates stay visible for review); or positive amount less payments (blank payments count as zero)",
					),
				rowOrder: z
					.array(z.number().int().min(0))
					.max(OS_SHEET_MAX_ROWS)
					.default([])
					.describe("Where each table row began, so a sort can be undone"),
				sort: z
					.object({
						column: z.number().int().min(0).max(OS_SHEET_MAX_COLUMNS),
						direction: z.enum(["asc", "desc"]),
					})
					.nullable()
					.default(null),
			}),
		)
		.optional()
		.describe(
			"A filter everyone sees: table rows whose value in a filtered column is not chosen are not shown. Omitted for no filter",
		),
});

export const OsWorkbookSchema = z.object({
	locale: OsLocaleSchema.optional(),
	currency: z
		.string()
		.regex(/^[A-Z]{3}$/)
		.optional(),
	activeSheetId: z.string().min(1).max(80),
	sheets: z
		.array(OsWorkbookSheetSchema)
		.min(1)
		.max(32)
		.refine(
			(sheets) => sheets.some((sheet) => !sheet.hidden),
			"At least one sheet must stay visible.",
		),
});

export type OsSheetCell = z.infer<typeof OsSheetCellSchema>;
export type OsWorkbookCellFormat = z.infer<typeof OsWorkbookCellFormatSchema>;
export type OsWorkbookCell = z.infer<typeof OsWorkbookCellSchema>;
export type OsWorkbookChart = z.infer<typeof OsWorkbookChartSchema>;
export type OsWorkbookColorRule = z.infer<typeof OsWorkbookColorRuleSchema>;
export type OsWorkbookPivot = z.infer<typeof OsWorkbookPivotSchema>;
export type OsWorkbookRange = z.infer<typeof OsWorkbookRangeSchema>;
export type OsWorkbookChoiceList = z.infer<typeof OsWorkbookChoiceListSchema>;
export type OsWorkbookChoiceEdit = z.infer<typeof OsWorkbookChoiceEditSchema>;
export type OsWorkbookSheet = z.infer<typeof OsWorkbookSheetSchema>;
export type OsWorkbook = z.infer<typeof OsWorkbookSchema>;
