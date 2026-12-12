import * as z from "zod";
import { WorkspaceFileReferenceSchema } from "./workspace-files";
import { OsLocaleSchema } from "./user-settings";
import { type JsonValue, JsonValueSchema } from "./common";
import {
	OS_DECK_MAX_SLIDES,
	OS_DOCUMENT_MAX_BLOCKS,
	OS_SHEET_CELL_MAX_LENGTH,
	OS_SHEET_MAX_COLUMNS,
	OS_SHEET_MAX_ROWS,
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "../utils/os-output-limits";
import { OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS } from "../utils/os-output-assets";
import {
	OsCreatedByKindSchema,
	OsDerivedAccessEnvelopeSchema,
} from "@tedix/api-contract/schemas/os-collaboration";

export const OsOutputKindSchema = z.enum([
	"document",
	"sheet",
	"presentation",
	"video",
]);

export const OsOutputStatusSchema = z.enum(["active", "archived"]);

/**
 * The file formats an output revision can be exported as.
 *
 * `pdf` and `png` are renderings — the output is laid out as HTML and printed
 * or photographed, so they apply to every kind. The three Office formats are
 * generated from the content model itself and are therefore kind-specific: a
 * spreadsheet becomes a workbook with its cells and formulas, not a picture of
 * one, and there is no meaningful `.xlsx` of a slide deck.
 */
export const OsOutputExportFormatSchema = z.enum([
	"pdf",
	"png",
	"xlsx",
	"docx",
	"pptx",
	"markdown",
	"html",
	"csv",
]);

/**
 * Which output kinds each export format applies to. Shared by the router,
 * which refuses an inapplicable format, and by the OS, which only offers the
 * applicable ones — one table, so the UI can never show a button the server
 * rejects.
 */
export const OS_OUTPUT_EXPORT_FORMAT_KINDS = {
	pdf: ["document", "sheet", "presentation", "video"],
	png: ["document", "sheet", "presentation", "video"],
	xlsx: ["sheet"],
	docx: ["document"],
	pptx: ["presentation"],
	markdown: ["document"],
	html: ["document", "presentation"],
	csv: ["sheet"],
} as const satisfies Record<
	z.infer<typeof OsOutputExportFormatSchema>,
	readonly OsOutputKind[]
>;

/** The export formats offered for one output kind, in presentation order. */
export function osOutputExportFormatsForKind(
	kind: OsOutputKind,
): Array<z.infer<typeof OsOutputExportFormatSchema>> {
	return OsOutputExportFormatSchema.options.filter((format) =>
		(OS_OUTPUT_EXPORT_FORMAT_KINDS[format] as readonly OsOutputKind[]).includes(
			kind,
		),
	);
}

/**
 * One image of an output, asked for by an editor that cannot load images
 * itself or by an agent that wants to look at one.
 */
export const OsOutputImageInputSchema = z.object({
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The workspace the caller believes the file is in; a file that has moved fails NOT_FOUND. Omit to skip that check.",
		),
	outputId: z.string().uuid(),
	url: z
		.string()
		.max(2_000)
		.regex(
			/^(?:https:\/\/|tedix-asset:[a-f0-9]{64}$)/i,
			"Use an https:// link or a tedix-asset: reference",
		)
		.describe(
			"Either a `tedix-asset:<sha256>` reference from the file's content (an image stored with the file), or an https image link the current revision uses: a slide image, a slide background, the organization logo of a deck with a logo element, or a document image.",
		),
});

export const OsOutputImageResultSchema = z.object({
	dataUrl: z
		.string()
		.describe("The image as a data URL, for display only; never store it."),
});

/** One image to store with an output, so content can name it by reference. */
export const OsOutputImageUploadInputSchema = z.object({
	workspaceId: z
		.string()
		.uuid()
		.optional()
		.describe(
			"The workspace the caller believes the file is in; a file that has moved fails NOT_FOUND. Omit to skip that check.",
		),
	outputId: z.string().uuid(),
	dataUrl: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.regex(/^data:image\//i, "Send the image as a data:image/... URL")
		.describe(
			"The image as a data URL: PNG, JPEG, GIF, WebP or self-contained SVG, at most 5 MB.",
		),
});

export const OsOutputImageUploadResultSchema = z.object({
	reference: z
		.string()
		.describe(
			"`tedix-asset:<sha256>`: put it where the content takes an image source (slide element `src`, slide `backgroundImage`, document image `attrs.src`).",
		),
});

/** One semantic block of a OS document output. */
export const OsDocumentBlockSchema = z.discriminatedUnion("type", [
	z.object({
		type: z.literal("heading"),
		level: z.number().int().min(1).max(4),
		text: z.string().max(2_000),
	}),
	z.object({ type: z.literal("paragraph"), text: z.string().max(20_000) }),
	z.object({
		type: z.literal("list"),
		ordered: z.boolean().default(false),
		items: z.array(z.string().max(2_000)).max(200),
	}),
	z.object({
		type: z.literal("code"),
		language: z
			.string()
			.max(60)
			.optional()
			.describe("Display-hint language tag; omitted for plain code"),
		text: z.string().max(40_000),
	}),
	z.object({ type: z.literal("quote"), text: z.string().max(20_000) }),
	z.object({
		type: z.literal("table"),
		headers: z.array(z.string().max(4_000)).min(1).max(64),
		rows: z.array(z.array(z.string().max(4_000)).max(64)).max(1_000),
		align: z
			.array(z.enum(["left", "center", "right"]).nullable())
			.max(64)
			.optional(),
		widths: z.array(z.number().int().min(40).max(2_000)).max(64).optional(),
	}),
	z.object({ type: z.literal("divider") }),
	WorkspaceFileReferenceSchema.extend({ type: z.literal("workspaceFile") }),
	z.object({ type: z.literal("callout"), text: z.string().max(20_000) }),
	z.object({
		type: z.literal("toggle"),
		summary: z.string().max(2_000),
		text: z.string().max(20_000),
	}),
	z.object({
		type: z.literal("checklist"),
		items: z
			.array(z.object({ text: z.string().max(20_000), checked: z.boolean() }))
			.max(200),
	}),
]);

export const OsSheetCellSchema = z.union([
	z.string().max(OS_SHEET_CELL_MAX_LENGTH),
	z.number(),
	z.boolean(),
	z.null(),
]);

/**
 * Tiptap-compatible rich-text JSON. The OS document editor persists this
 * alongside `blocks`: rich text owns the interactive round-trip while blocks
 * stay the stable semantic/headless projection used by patchDocument.
 */
export interface OsRichTextNode {
	type: string;
	attrs?: Record<string, JsonValue>;
	marks?: Array<{ type: string; attrs?: Record<string, JsonValue> }>;
	text?: string;
	content?: OsRichTextNode[];
}

const OsRichTextMarkSchema = z.object({
	type: z.string().min(1).max(80),
	attrs: z
		.record(z.string(), JsonValueSchema)
		.optional()
		.describe(
			"Mark-specific attributes; omitted when the mark has no parameters",
		),
});

export const OsRichTextNodeSchema: z.ZodType<OsRichTextNode> = z.lazy(() =>
	z.object({
		type: z.string().min(1).max(80),
		attrs: z
			.record(z.string(), JsonValueSchema)
			.optional()
			.describe(
				"Node-specific attributes; omitted for nodes with no parameters",
			),
		marks: z
			.array(OsRichTextMarkSchema)
			.max(32)
			.optional()
			.describe("Inline marks; omitted when text has no formatting"),
		text: z
			.string()
			.max(200_000)
			.optional()
			.describe("Text payload; omitted for structural nodes"),
		content: z
			.array(OsRichTextNodeSchema)
			.max(10_000)
			.optional()
			.describe("Child nodes; omitted for leaf nodes"),
	}),
);

export const OsRichTextDocumentSchema = z.object({
	type: z.literal("doc"),
	content: z.array(OsRichTextNodeSchema).max(10_000).default([]),
});

export const OsDocumentAppearanceSchema = z
	.object({
		typeface: z.enum(["sans", "serif", "mono"]).default("sans"),
		wide: z.boolean().default(false),
		footer: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.regex(/^[^\n\r]*$/, "The page footer is one line")
			.optional()
			.describe(
				"One line printed small at the bottom of every page after the first in a PDF export; omitted for no page footer",
			),
	})
	.strict();

export const OsWorkbookCellFormatSchema = z.object({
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
		])
		.optional()
		.describe("Number presentation override; omitted for automatic formatting"),
	decimals: z.number().int().min(0).max(15).optional(),
});

export const OsWorkbookCellSchema = z.object({
	/** User-authored literal or formula beginning with `=`. */
	input: z.string().max(OS_SHEET_CELL_MAX_LENGTH).default(""),
	/** Deterministic cached display value; recalculated by editors after writes. */
	value: OsSheetCellSchema.default(null),
	format: OsWorkbookCellFormatSchema.optional().describe(
		"Cell-local visual formatting; omitted when the workbook defaults apply",
	),
});

export const OsWorkbookColumnSchema = z.object({
	id: z.string().min(1).max(80),
	label: z.string().min(1).max(200),
	width: z.number().int().min(36).max(640).default(120),
});

export const OsWorkbookChartSchema = z.object({
	id: z.string().min(1).max(80),
	type: z.enum(["line", "area", "pie", "stackedBar"]),
	range: z.string().min(1).max(8_192),
	title: z.string().max(200).default(""),
	xAxisTitle: z.string().max(100).default(""),
	yAxisTitle: z.string().max(100).default(""),
	legend: z.boolean().default(true),
	firstRowHeaders: z.boolean().default(false),
	firstColLabels: z.boolean().default(true),
	smooth: z.boolean().default(false),
	x: z.number().int().min(0).max(2_000_000).default(0),
	y: z.number().int().min(0).max(2_000_000).default(0),
	width: z.number().int().min(240).max(1_600).default(520),
	height: z.number().int().min(160).max(1_200).default(320),
});

export const OsWorkbookPivotSchema = z.object({
	sourceSheetId: z.string().min(1).max(80),
	sourceRange: z.string().min(1).max(8_192),
	rowField: z.string().min(1).max(200),
	columnField: z.string().max(200).default(""),
	valueField: z.string().min(1).max(200),
	aggregate: z.enum(["sum", "count", "average", "min", "max"]).default("sum"),
	showRowTotals: z.boolean().default(true),
	showColumnTotals: z.boolean().default(true),
	filterField: z.string().max(200).default(""),
	filterValues: z.array(z.string().max(200)).max(500).default([]),
});

export const OsWorkbookSheetSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().min(1).max(120),
	columns: z.array(OsWorkbookColumnSchema).min(1).max(OS_SHEET_MAX_COLUMNS),
	rows: z
		.array(z.array(OsWorkbookCellSchema.nullable()).max(OS_SHEET_MAX_COLUMNS))
		.max(OS_SHEET_MAX_ROWS),
	charts: z.array(OsWorkbookChartSchema).max(100).optional(),
	pivot: OsWorkbookPivotSchema.optional(),
	rowHeights: z
		.array(z.number().int().min(20).max(600))
		.max(OS_SHEET_MAX_ROWS)
		.optional(),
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
					.min(0)
					.max(OS_SHEET_MAX_ROWS)
					.describe("The header row; the table's rows below it are filtered"),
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
	sheets: z.array(OsWorkbookSheetSchema).min(1).max(32),
});

export const OsPresentationElementTypeSchema = z.enum([
	"title",
	"subtitle",
	"text",
	"bullet",
	"label",
	"card",
	"box",
	"image",
	"svg",
	"divider",
	"shape",
	"arrow",
	"logo",
	"sectionLabel",
	"tonePill",
]);

export const OsPresentationElementPropsSchema = z.object({
	eyebrow: z.string().max(300).optional(),
	title: z.string().max(2_000).optional(),
	body: z.string().max(OS_SLIDE_MAX_TEXT_CHARS).optional(),
	tone: z
		.enum(["neutral", "accent", "success", "warning", "danger", "info"])
		.optional(),
	highlight: z.array(z.string().min(1).max(300)).max(100).optional(),
	from: z
		.object({
			x: z.number().min(OS_SLIDE_MIN_X).max(OS_SLIDE_MAX_X),
			y: z.number().min(OS_SLIDE_MIN_Y).max(OS_SLIDE_MAX_Y),
		})
		.optional(),
	to: z
		.object({
			x: z.number().min(OS_SLIDE_MIN_X).max(OS_SLIDE_MAX_X),
			y: z.number().min(OS_SLIDE_MIN_Y).max(OS_SLIDE_MAX_Y),
		})
		.optional(),
	label: z.string().max(300).optional(),
	dashed: z.boolean().optional(),
	strokeWidth: z.number().min(0.5).max(24).optional(),
	color: z.string().max(32).optional(),
	kind: z.enum(["rectangle", "ellipse"]).default("rectangle").optional(),
	radius: z.number().min(0).max(600).optional(),
	compact: z.boolean().optional(),
	autoHeight: z
		.boolean()
		.optional()
		.describe(
			"Text that grows or shrinks with its content; `height` then records the last measured height. Omitted for a fixed height",
		),
	topStripe: z
		.boolean()
		.optional()
		.describe("A card's colored stripe along its top edge; omitted for none"),
	focalPoint: z
		.object({
			x: z.number().min(0).max(1),
			y: z.number().min(0).max(1),
		})
		.optional()
		.describe(
			"The point of an image or SVG that stays in view inside its frame, as a 0-1 fraction from the top-left; omitted for centered",
		),
});
export type OsPresentationElementProps = z.infer<
	typeof OsPresentationElementPropsSchema
>;

export const OsPresentationElementSchema = z.object({
	id: z.string().min(1).max(80),
	type: OsPresentationElementTypeSchema,
	x: z
		.number()
		.min(OS_SLIDE_MIN_X)
		.max(OS_SLIDE_MAX_X)
		.describe(
			"Left edge on the 1200-wide slide; up to 100 past either edge lets an element bleed off the slide",
		),
	y: z
		.number()
		.min(OS_SLIDE_MIN_Y)
		.max(OS_SLIDE_MAX_Y)
		.describe(
			"Top edge on the 675-high slide; up to 100 past either edge lets an element bleed off the slide",
		),
	width: z
		.number()
		.min(1)
		.max(OS_SLIDE_MAX_X - OS_SLIDE_MIN_X),
	height: z
		.number()
		.min(1)
		.max(OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y),
	text: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe(
			"Visible or accessible text; omitted for purely graphical elements",
		),
	src: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.optional()
		.describe(
			"Image source: an https link, a `tedix-asset:<sha256>` reference to an image stored with the file, or an embedded data:image URL, which a save stores with the file and replaces with its reference. Omitted for non-image elements",
		),
	props: OsPresentationElementPropsSchema.optional(),
	style: z
		.object({
			fontFamily: z
				.string()
				.max(120)
				.optional()
				.describe("Font override; omitted for the presentation default"),
			fontSize: z
				.number()
				.min(8)
				.max(180)
				.optional()
				.describe("Font size override; omitted for the element-type default"),
			fontWeight: z
				.enum(["light", "normal", "medium", "semibold", "bold"])
				.optional()
				.describe("Font weight override; omitted for the element-type default"),
			lineHeight: z
				.number()
				.positive()
				.optional()
				.describe(
					"Line height multiplier; omitted for the font-size-based default",
				),
			letterSpacing: z
				.number()
				.optional()
				.describe(
					"Letter spacing in pixels on the 1200-wide canvas; omitted for normal spacing",
				),
			padding: z
				.number()
				.min(0)
				.max(200)
				.optional()
				.describe("Inner padding in canvas pixels; omitted for no padding"),
			verticalAlign: z
				.enum(["top", "middle", "bottom"])
				.optional()
				.describe("Vertical text alignment; omitted for top alignment"),
			color: z
				.string()
				.max(32)
				.optional()
				.describe("Foreground color override; omitted for the slide default"),
			background: z
				.string()
				.max(512)
				.optional()
				.describe("Element background override; omitted for transparent"),
			borderColor: z
				.string()
				.max(32)
				.optional()
				.describe("Border color override; omitted when no border is drawn"),
			borderWidth: z
				.number()
				.min(0)
				.max(24)
				.optional()
				.describe("Border width override; omitted when no border is drawn"),
			borderStyle: z
				.enum(["solid", "dashed", "dotted"])
				.optional()
				.describe("Border pattern; omitted for solid when a border is drawn"),
			borderRadius: z
				.number()
				.min(0)
				.max(200)
				.optional()
				.describe("Corner radius override; omitted for square corners"),
			textAlign: z
				.enum(["left", "center", "right"])
				.optional()
				.describe("Text alignment override; omitted for left alignment"),
			opacity: z
				.number()
				.min(0)
				.max(1)
				.optional()
				.describe("Element opacity override; omitted for fully opaque"),
			rotation: z
				.number()
				.min(-360)
				.max(360)
				.optional()
				.describe("Rotation in degrees; omitted for no rotation"),
			fit: z
				.enum(["contain", "cover"])
				.optional()
				.describe(
					"How an image or SVG fills its box: cover crops to fill; omitted for contain",
				),
		})
		.default({}),
});

export const OsPresentationCanvasSlideSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().min(1).max(200),
	layout: z
		.enum(["blank", "title", "title-content", "two-column", "four-card"])
		.default("blank"),
	background: z.string().max(2_000).default("#ffffff"),
	backgroundImage: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.optional()
		.describe(
			"Background image, in the same forms as an element's image source; omitted for none",
		),
	dotGridOpacity: z.number().min(0).max(1).optional(),
	insetSurface: z
		.object({
			color: z.string().max(32).default("#ffffff"),
			inset: z.number().min(0).max(200).default(24),
			radius: z.number().min(0).max(200).default(8),
		})
		.optional(),
	elements: z
		.array(OsPresentationElementSchema)
		.max(OS_SLIDE_MAX_ELEMENTS)
		.default([]),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe("Speaker notes; omitted when the author added none"),
});

/** All the text one slide carries: its elements' text and its notes. */
export function presentationSlideTextLength(slide: {
	elements?: ReadonlyArray<{
		text?: string;
		props?: {
			eyebrow?: string;
			title?: string;
			body?: string;
			label?: string;
			highlight?: readonly string[];
		};
	}>;
	notes?: string;
}): number {
	let total = slide.notes?.length ?? 0;
	for (const element of slide.elements ?? []) {
		const props = element.props;
		total +=
			(element.text?.length ?? 0) +
			(props?.eyebrow?.length ?? 0) +
			(props?.title?.length ?? 0) +
			(props?.body?.length ?? 0) +
			(props?.label?.length ?? 0);
		for (const item of props?.highlight ?? []) total += item.length;
	}
	return total;
}

/**
 * Deck-level typography: the font stacks a whole deck falls back to, named the
 * way PowerPoint's theme splits them — one for titles, one for everything
 * else. An element's own `style.fontFamily` always wins over these.
 */
export const OsPresentationThemeSchema = z
	.object({
		headingFont: z
			.string()
			.max(120)
			.optional()
			.describe(
				"CSS font stack applied to title and subtitle elements; omitted for the presentation default",
			),
		bodyFont: z
			.string()
			.max(120)
			.optional()
			.describe(
				"CSS font stack applied to every other text element; omitted for the presentation default",
			),
	})
	.strict();

/** A logo drawn in one corner of every slide. */
export const OsPresentationLogoSchema = z
	.object({
		src: z
			.string()
			.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
			.describe(
				"Logo image: an https link, a `tedix-asset:<sha256>` reference or an embedded data:image URL, stored with the file on save",
			),
		position: z
			.enum(["top-left", "top-right", "bottom-left", "bottom-right"])
			.default("top-right"),
		showOnCover: z
			.boolean()
			.default(false)
			.describe("Whether the first slide shows the logo too"),
		alt: z.string().max(300).optional(),
	})
	.strict();
export type OsPresentationLogo = z.infer<typeof OsPresentationLogoSchema>;

export const OsPresentationDeckSchema = z.object({
	width: z.literal(1_200).default(1_200),
	height: z.literal(675).default(675),
	activeSlideId: z.string().min(1).max(80),
	theme: OsPresentationThemeSchema.optional().describe(
		"Deck-level font defaults shared by every slide; omitted for the presentation default",
	),
	logo: OsPresentationLogoSchema.optional().describe(
		"A logo in one corner of every slide; omitted for none",
	),
	slides: z
		.array(
			OsPresentationCanvasSlideSchema.refine(
				(slide) =>
					presentationSlideTextLength(slide) <= OS_SLIDE_MAX_TEXT_CHARS,
				`A slide holds at most ${OS_SLIDE_MAX_TEXT_CHARS} characters of text in all`,
			),
		)
		.max(OS_DECK_MAX_SLIDES),
});

/** An outline is laid out automatically unless the agent supplies canvas overrides. */
export const OsPresentationSlideOutlineSchema = z.object({
	title: z.string().min(1).max(300),
	bullets: z.array(z.string().max(2_000)).max(30).default([]),
	canvas: z
		.object({
			layout: OsPresentationCanvasSlideSchema.shape.layout.unwrap().optional(),
			background: OsPresentationCanvasSlideSchema.shape.background
				.unwrap()
				.optional(),
			backgroundImage: OsPresentationCanvasSlideSchema.shape.backgroundImage,
			dotGridOpacity: OsPresentationCanvasSlideSchema.shape.dotGridOpacity,
			insetSurface: OsPresentationCanvasSlideSchema.shape.insetSurface,
			elements: z
				.array(OsPresentationElementSchema)
				.max(OS_SLIDE_MAX_ELEMENTS)
				.optional(),
		})
		.optional()
		.describe(
			"Optional visual slide overrides, including elements and backgrounds; omitted for automatic outline layout",
		),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe(
			"Speaker notes; omitted when the caller has none to set, matching OsPresentationSlideSchema. A replace that omits it clears the slide notes.",
		),
});

/**
 * One patch operation over a presentation output's slide list. Operations
 * apply in order against the evolving list: `insert` accepts indices
 * 0..length (appending at length); `replace`, `delete` and `move` require
 * existing indices.
 */
export const OsPresentationPatchOpSchema = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("insert"),
		index: z.number().int().nonnegative(),
		slide: OsPresentationSlideOutlineSchema,
	}),
	z.object({
		op: z.literal("replace"),
		index: z.number().int().nonnegative(),
		slide: OsPresentationSlideOutlineSchema,
	}),
	z.object({
		op: z.literal("delete"),
		index: z.number().int().nonnegative(),
	}),
	z.object({
		op: z.literal("move"),
		from: z.number().int().nonnegative(),
		to: z.number().int().nonnegative(),
	}),
]);

/**
 * One patch operation over a document output's block list. Operations apply
 * in order against the evolving list: `insert` accepts indices 0..length
 * (appending at length), `replace` and `delete` require an existing index.
 */
export const OsDocumentPatchOpSchema = z.discriminatedUnion("op", [
	z.object({
		op: z.literal("insert"),
		index: z.number().int().nonnegative(),
		block: OsDocumentBlockSchema,
	}),
	z.object({
		op: z.literal("replace"),
		index: z.number().int().nonnegative(),
		block: OsDocumentBlockSchema,
	}),
	z.object({
		op: z.literal("delete"),
		index: z.number().int().nonnegative(),
	}),
]);

/**
 * An in-place edit a workspace app asks for through `outputs.patch`. The kind
 * must match the granted Output; `expectedRevision` is required, so an edit
 * made against a stale read fails as a conflict instead of landing.
 */
export const OsOutputPatchSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		kind: z.literal("document"),
		ops: z.array(OsDocumentPatchOpSchema).min(1).max(100),
		expectedRevision: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("presentation"),
		ops: z.array(OsPresentationPatchOpSchema).min(1).max(100),
		expectedRevision: z.number().int().positive(),
	}),
	z.strictObject({
		kind: z.literal("sheet"),
		startRow: z.number().int().nonnegative(),
		startColumn: z.number().int().nonnegative(),
		cells: z
			.array(z.array(OsSheetCellSchema).min(1).max(OS_SHEET_MAX_COLUMNS))
			.min(1)
			.max(200),
		expectedRevision: z.number().int().positive(),
	}),
]);

/** One slide of a OS presentation output. */
export const OsPresentationSlideSchema = z.object({
	title: z.string().max(300),
	bullets: z.array(z.string().max(2_000)).max(30).default([]),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe("Speaker notes; omitted when the author added none"),
});

/**
 * The semantic content body of one output revision, discriminated by the
 * output's kind — a document is typed blocks, a sheet is a bounded
 * columns-and-rows grid, a presentation is a slide outline. Persisted as the
 * JSON text `os_output_revisions.content`; the router refuses a body whose
 * `kind` does not match the output it revises.
 */
export const OsOutputContentSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z.literal("document"),
		appearance: OsDocumentAppearanceSchema.optional().describe(
			"Shared document typeface and measure; omitted for the default sans, 700px presentation",
		),
		file: z
			.object({
				workspaceId: z.uuid(),
				resourceId: z.uuid(),
				extract: z
					.array(OsDocumentBlockSchema)
					.max(2_000)
					.optional()
					.describe(
						"Readable text of an uploaded spreadsheet, Word document or slide deck, kept to its start; omitted for other files and earlier uploads",
					),
			})
			.optional()
			.describe(
				"Workspace file to preview; access is checked independently on every read",
			),
		blocks: z.array(OsDocumentBlockSchema).max(OS_DOCUMENT_MAX_BLOCKS),
		richText: OsRichTextDocumentSchema.describe(
			"Rich interactive document body; blocks remain its semantic/headless projection",
		),
	}),
	z.object({
		kind: z.literal("sheet"),
		columns: z.array(z.string().min(1).max(200)).max(OS_SHEET_MAX_COLUMNS),
		rows: z
			.array(z.array(OsSheetCellSchema).max(OS_SHEET_MAX_COLUMNS))
			.max(OS_SHEET_MAX_ROWS),
		workbook: OsWorkbookSchema.describe(
			"Multi-sheet workbook state; columns/rows mirror the active sheet for compatibility",
		),
	}),
	z.object({
		kind: z.literal("presentation"),
		slides: z.array(OsPresentationSlideSchema).max(OS_DECK_MAX_SLIDES),
		deck: OsPresentationDeckSchema.describe(
			"Visual 1200x675 slide canvas; slides remain its semantic/headless projection",
		),
	}),
	z.object({
		kind: z.literal("video"),
		renderId: z
			.uuid()
			.describe(
				"Id of a completed historical video render, served through the authenticated media route",
			),
		mimeType: z.literal("video/mp4"),
		caption: z
			.string()
			.max(2_000)
			.optional()
			.describe("Optional human-readable context for the rendered video"),
		delivery: z
			.object({
				status: z.enum(["candidate", "approved", "rejected"]),
				verdict: z
					.enum(["pass", "revise", "reject"])
					.optional()
					.describe("Absent until an independent quality verdict exists"),
				score: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"Absent when the quality gate did not emit a numeric score",
					),
				productRef: z
					.string()
					.max(300)
					.optional()
					.describe(
						"Absent for video outputs that are not tied to one product SKU",
					),
			})
			.strict()
			.optional()
			.describe(
				"Explicit quality-gate state; only approved videos are official deliverables",
			),
	}),
]);

/**
 * Body accepted when an output is created or revised.
 *
 * Same shape as `OsOutputContentSchema`, but a document body refuses keys it
 * does not know. The lenient schema would strip them, so a body such as
 * `{ kind: "document", blocks: [], markdown: "..." }`, or rich text with
 * `children` instead of `content`, used to be stored as an empty document with
 * no error. Stored revisions are still read with the lenient schema.
 *
 * A document may be sent as `richText` alone: the server always rebuilds
 * `blocks` from rich text, so requiring an empty `blocks` beside it only
 * refused a complete body.
 */
const [
	OsDocumentContentSchema,
	OsSheetContentSchema,
	OsPresentationContentSchema,
	...OsOtherOutputContentSchemas
] = OsOutputContentSchema.options;
export const OsOutputContentInputSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		...OsDocumentContentSchema.shape,
		blocks: OsDocumentContentSchema.shape.blocks
			.default([])
			.describe(
				"Document body as typed blocks. May be left out when richText is sent: blocks are then rebuilt from it.",
			),
		richText: z
			.strictObject(OsRichTextDocumentSchema.shape)
			.optional()
			.describe(
				"Rich interactive document body; blocks remain its semantic/headless projection",
			),
	}),
	OsSheetContentSchema.extend({
		workbook: OsWorkbookSchema.optional().describe(
			"Multi-sheet workbook state; rebuilt from columns/rows when omitted",
		),
	}),
	OsPresentationContentSchema.extend({
		deck: OsPresentationDeckSchema.optional().describe(
			"Visual 1200x675 slide canvas; rebuilt from the slide outline when omitted",
		),
	}),
	...OsOtherOutputContentSchemas,
]);

/** A Tedix OS output: a durable, revisioned deliverable. */
export const OsOutputSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	workspaceId: z
		.string()
		.nullable()
		.describe(
			"Optional workspace grouping context (no FK — outputs are durable deliverables that outlive workspace lifecycle); null for org-level outputs",
		),
	kind: OsOutputKindSchema,
	title: z.string(),
	status: OsOutputStatusSchema,
	currentRevisionId: z
		.string()
		.uuid()
		.describe(
			"Latest revision id, maintained by the revision write batch (plain text, no FK); always set — creation writes revision 1",
		),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
	updatedAt: z.string(),
	pinnedAt: z
		.string()
		.nullable()
		.optional()
		.describe(
			"When the file was pinned inside its workspace; null for unpinned files, and absent on rows served by a storage version that predates workspace organization",
		),
	folderPath: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Folder-like grouping inside the workspace (slash-separated); null for the workspace root, and absent on rows served by a storage version that predates workspace organization",
		),
});

/**
 * A folder path inside a workspace's file list: slash-separated, non-empty
 * segments, no leading or trailing slashes. Folders exist only through the
 * files placed in them; an empty folder has no record.
 */
export const OsOutputFolderPathSchema = z
	.string()
	.trim()
	.min(1)
	.max(200)
	.regex(
		/^[^/]+(\/[^/]+)*$/,
		"Folder paths are slash-separated names with no empty segments",
	);

/**
 * Which skill run authored an output revision. Carries no FK and is never
 * inferred from the caller principal: it is only ever the lineage the workflow
 * bridge forwarded. The referenced run or skill may have been pruned, so
 * readers must render an orphaned id gracefully.
 */
export const OsOutputProducerSchema = z.object({
	skillRunId: z.string(),
	skillId: z
		.string()
		.nullable()
		.describe("Owning skill; null when only the run id was forwarded"),
});

/** One immutable output revision; `revision` is a per-output 1-based counter. */
export const OsOutputRevisionSchema = z.object({
	id: z.string().uuid(),
	organizationId: z.string(),
	outputId: z.string().uuid(),
	revision: z.number().int().positive(),
	content: OsOutputContentSchema,
	note: z
		.string()
		.nullable()
		.describe(
			"Optional revision message describing the edit; null when none was given",
		),
	producedBy: OsOutputProducerSchema.nullable().describe(
		"Skill run that authored this revision; null for a human-authored revision and for every revision written before producer lineage was recorded",
	),
	accessEnvelope: OsDerivedAccessEnvelopeSchema.nullable().describe(
		"Immutable source-derived viewer requirements; null means legacy or unverifiable provenance and must fail closed when shared",
	),
	createdByKind: OsCreatedByKindSchema,
	createdById: z.string(),
	createdAt: z.string(),
});

/** Compact, inert library previews. No rich HTML, formulas, or image sources are returned. */
export const OsOutputLibraryPreviewSchema = z.discriminatedUnion("kind", [
	z.object({
		kind: z
			.literal("metadata")
			.describe("Content is loaded only when the output is opened"),
	}),
	z.object({
		kind: z.literal("unavailable"),
		reason: z.literal("source_access_unavailable"),
	}),
	z.object({
		kind: z.literal("document"),
		lines: z.array(z.string().max(240)).max(6),
		blockCount: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("sheet"),
		columns: z.array(z.string().max(80)).max(6),
		rows: z.array(z.array(OsSheetCellSchema).max(6)).max(5),
		rowCount: z.number().int().nonnegative(),
		columnCount: z.number().int().nonnegative(),
		sheetCount: z.number().int().positive(),
	}),
	z.object({
		kind: z.literal("presentation"),
		title: z.string().max(300),
		bullets: z.array(z.string().max(240)).max(4),
		slideCount: z.number().int().nonnegative(),
	}),
	z.object({
		kind: z.literal("video"),
		mimeType: z.literal("video/mp4"),
		caption: z
			.string()
			.max(240)
			.optional()
			.describe("Omitted when the video output has no authored caption"),
		delivery: z
			.object({
				status: z.enum(["candidate", "approved", "rejected"]),
				verdict: z
					.enum(["pass", "revise", "reject"])
					.optional()
					.describe("Absent until an independent quality verdict exists"),
				score: z
					.number()
					.min(0)
					.max(100)
					.optional()
					.describe(
						"Absent when the quality gate did not emit a numeric score",
					),
			})
			.strict()
			.optional()
			.describe(
				"Absent for legacy video outputs that predate explicit delivery-state publication",
			),
	}),
]);

export type OsOutputKind = z.infer<typeof OsOutputKindSchema>;
export type OsOutputStatus = z.infer<typeof OsOutputStatusSchema>;
export type OsOutputExportFormat = z.infer<typeof OsOutputExportFormatSchema>;
export type OsDocumentBlock = z.infer<typeof OsDocumentBlockSchema>;
export type OsRichTextDocument = z.infer<typeof OsRichTextDocumentSchema>;
export type OsDocumentPatchOp = z.infer<typeof OsDocumentPatchOpSchema>;
export type OsSheetCell = z.infer<typeof OsSheetCellSchema>;
export type OsWorkbookCellFormat = z.infer<typeof OsWorkbookCellFormatSchema>;
export type OsWorkbookCell = z.infer<typeof OsWorkbookCellSchema>;
export type OsWorkbookColumn = z.infer<typeof OsWorkbookColumnSchema>;
export type OsWorkbookChart = z.infer<typeof OsWorkbookChartSchema>;
export type OsWorkbookPivot = z.infer<typeof OsWorkbookPivotSchema>;
export type OsWorkbookSheet = z.infer<typeof OsWorkbookSheetSchema>;
export type OsWorkbook = z.infer<typeof OsWorkbookSchema>;
export type OsPresentationSlide = z.infer<typeof OsPresentationSlideSchema>;
export type OsPresentationElementType = z.infer<
	typeof OsPresentationElementTypeSchema
>;
export type OsPresentationElement = z.infer<typeof OsPresentationElementSchema>;
export type OsPresentationCanvasSlide = z.infer<
	typeof OsPresentationCanvasSlideSchema
>;
export type OsPresentationDeck = z.infer<typeof OsPresentationDeckSchema>;
export type OsPresentationTheme = z.infer<typeof OsPresentationThemeSchema>;
export type OsOutputContent = z.infer<typeof OsOutputContentSchema>;
export type OsOutputContentInput = z.input<typeof OsOutputContentInputSchema>;
export type OsOutput = z.infer<typeof OsOutputSchema>;
export type OsOutputRevision = z.infer<typeof OsOutputRevisionSchema>;
export type OsOutputLibraryPreview = z.infer<
	typeof OsOutputLibraryPreviewSchema
>;
