import * as z from "zod";
import { OsChartOptionsSchema } from "./os-output-workbook";
import { OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS } from "../utils/os-output-assets";
import {
	WORKBOOK_LINK_MAX_LENGTH,
	externalWorkbookLink,
} from "../utils/workbook-links";
import {
	OS_DECK_MAX_SLIDES,
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
	OS_SLIDE_TABLE_MAX_ROWS,
	OS_SLIDE_TABLE_MAX_COLUMNS,
	OS_SLIDE_TABLE_MAX_CELL_CHARS,
	OS_SLIDE_CHART_MAX_CATEGORIES,
	OS_SLIDE_CHART_MAX_SERIES,
} from "../utils/os-output-limits";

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
	"table",
	"chart",
]);

export function supportsSlideLink(
	type: z.infer<typeof OsPresentationElementTypeSchema>,
) {
	return type !== "table" && type !== "chart" && type !== "arrow";
}

const tableRowsSchema = z
	.array(
		z
			.array(z.string().max(OS_SLIDE_TABLE_MAX_CELL_CHARS))
			.min(1)
			.max(OS_SLIDE_TABLE_MAX_COLUMNS),
	)
	.min(1)
	.max(OS_SLIDE_TABLE_MAX_ROWS)
	.refine((rows) => rows.every((row) => row.length === rows[0]?.length), {
		message: "Table rows must have the same number of cells",
	});

const cellColor = z.string().regex(/^#[0-9a-f]{6}$/i);
const slideTableCellStyle = z
	.object({
		color: cellColor.optional(),
		background: cellColor.optional(),
		fontFamily: z
			.string()
			.regex(/^[\p{L}\p{N} ._-]{1,120}$/u)
			.optional(),
		fontSize: z.number().min(1).max(400).optional(),
		borderTop: cellColor.optional(),
		borderRight: cellColor.optional(),
		borderBottom: cellColor.optional(),
		borderLeft: cellColor.optional(),
	})
	.strict();

export type OsSlideTableCellStyle = z.infer<typeof slideTableCellStyle>;

export const OsSheetChartSourceSchema = z.object({
	outputId: z.string().uuid(),
	sheetId: z.string().min(1).max(80),
	chartId: z.string().min(1).max(80),
});

export const OsSheetChartSnapshotSchema = z.object({
	src: z.string().max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS),
	text: z.string().max(200),
});

export type OsSheetChartSource = z.infer<typeof OsSheetChartSourceSchema>;
export type OsSheetChartSnapshot = z.infer<typeof OsSheetChartSnapshotSchema>;

export const OsSlideChartSchema = OsChartOptionsSchema.extend({
	categories: z
		.array(z.string().max(200))
		.min(1)
		.max(OS_SLIDE_CHART_MAX_CATEGORIES),
	series: z
		.array(
			z.object({
				name: z.string().max(200),
				values: z.array(z.number()).min(1).max(OS_SLIDE_CHART_MAX_CATEGORIES),
			}),
		)
		.min(1)
		.max(OS_SLIDE_CHART_MAX_SERIES),
}).refine((chart) =>
	chart.series.every(
		(series) => series.values.length === chart.categories.length,
	),
);
export type OsSlideChart = z.infer<typeof OsSlideChartSchema>;

const sheetSource = OsSheetChartSourceSchema.omit({ chartId: true });
export const OsSlideSheetSourceSchema = z.discriminatedUnion("kind", [
	sheetSource.extend({
		kind: z.literal("chart"),
		chartId: OsSheetChartSourceSchema.shape.chartId,
	}),
	sheetSource.extend({
		kind: z.literal("table"),
		range: z.string().min(1).max(32),
	}),
]);
export type OsSlideSheetSource = z.infer<typeof OsSlideSheetSourceSchema>;
export const OsSlideSheetLinkProofSchema = z.string().regex(/^[\w-]{43}$/);

export const OsSlideSheetValuesSchema = z.discriminatedUnion("kind", [
	z.object({ kind: z.literal("chart"), chart: OsSlideChartSchema }),
	z.object({ kind: z.literal("table"), rows: tableRowsSchema }),
]);
export type OsSlideSheetValues = z.infer<typeof OsSlideSheetValuesSchema>;
export const OsSlideSheetViewSchema = z
	.array(
		z.object({
			slideId: z.string().min(1).max(80),
			elementId: z.string().min(1).max(80),
			values: OsSlideSheetValuesSchema,
		}),
	)
	.min(1)
	.max(1_000);
export type OsSlideSheetView = z.infer<typeof OsSlideSheetViewSchema>;

const connectorAttachment = z.object({
	shapeId: z.string().min(1).max(80),
	side: z.enum(["top", "right", "bottom", "left"]),
});
export type OsSlideConnectorAttachment = z.infer<typeof connectorAttachment>;

export const OsPresentationElementPropsSchema = z.object({
	chart: OsSlideChartSchema.optional(),
	sheetSource: OsSlideSheetSourceSchema.optional().describe(
		"Source of a linked chart or table. Its displayed values are stored in chart or rows and can be read without access to the source file.",
	),
	sheetLinkProof: OsSlideSheetLinkProofSchema.optional(),
	rows: tableRowsSchema
		.optional()
		.describe(
			"Required for table elements: a rectangular grid of plain-text cells in row and column order, including empty cells",
		),
	tableCellStyles: z
		.array(
			z.array(slideTableCellStyle.nullable()).max(OS_SLIDE_TABLE_MAX_COLUMNS),
		)
		.max(OS_SLIDE_TABLE_MAX_ROWS)
		.optional(),
	sheetChart: OsSheetChartSourceSchema.optional().describe(
		"Source for an explicit refresh of an embedded chart snapshot. Reading or exporting the slide uses its stored image and does not read or share the source sheet.",
	),
	sheetChartSnapshot: z
		.literal(true)
		.optional()
		.describe(
			"The saved image of a Sheet chart copied without its source link.",
		),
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
	fromAttachment: connectorAttachment.optional(),
	toAttachment: connectorAttachment.optional(),
	arrowhead: z.literal("none").optional(),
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
	cropZoom: z
		.number()
		.min(1)
		.max(5)
		.optional()
		.describe(
			"Manual picture crop: zoom relative to cover fit, with focalPoint positioning the visible area",
		),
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

const presentationElementObject = z.object({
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
			"Visible or accessible text; use [words](https://example.com) for a link on text, or link for the whole element. Omitted for purely graphical elements",
		),
	src: z
		.string()
		.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
		.optional()
		.describe(
			"Image source: an https link, a `tedix-asset:<sha256>` reference to an image stored with the file, or an embedded data:image URL, which a save stores with the file and replaces with its reference. Omitted for non-image elements",
		),
	link: z
		.string()
		.max(WORKBOOK_LINK_MAX_LENGTH)
		.refine(
			(value) => !!externalWorkbookLink(value),
			"Use an http, https or mailto address",
		)
		.optional()
		.describe(
			"Optional http, https or mailto address for the entire text box, shape or picture.",
		),
	props: OsPresentationElementPropsSchema.optional(),
	placeholderId: z.string().min(1).max(80).optional(),
	layoutOverrides: z
		.enum(["x", "y", "width", "height"])
		.array()
		.max(4)
		.optional(),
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

export const OsPresentationElementSchema = presentationElementObject
	.refine((element) => !element.link || supportsSlideLink(element.type), {
		path: ["link"],
		message: "Links are supported on text boxes, shapes and pictures",
	})
	.refine((element) => (element.type === "table") === !!element.props?.rows, {
		path: ["props", "rows"],
		message: "Rows are required for a table and only supported on tables",
	})
	.refine((element) => (element.type === "chart") === !!element.props?.chart, {
		path: ["props", "chart"],
		message:
			"Chart data is required on chart elements and only supported on charts",
	})
	.refine(
		(element) =>
			!element.props?.sheetSource ||
			(element.type === element.props.sheetSource.kind &&
				!!element.props.sheetLinkProof),
		{
			path: ["props", "sheetSource"],
			message:
				"A sheet link must match its slide element type and include its proof",
		},
	);

const skippedSlide = z
	.boolean()
	.optional()
	.describe("Skip this slide when presenting, printing or exporting to PDF.");

export const OsPresentationCanvasSlideSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().min(1).max(200),
	skipped: skippedSlide,
	nameMode: z
		.enum(["title", "custom"])
		.optional()
		.describe(
			"Whether the navigation label follows the title or uses the given name",
		),
	layout: z
		.enum(["blank", "title", "title-content", "two-column", "four-card"])
		.default("blank"),
	layoutId: z.string().min(1).max(80).optional(),
	backgroundOverride: z.boolean().optional(),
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
			rows?: readonly (readonly string[])[];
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
		for (const row of props?.rows ?? [])
			for (const cell of row) total += cell.length;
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
		background: z
			.string()
			.regex(/^#[0-9a-f]{6}$/i)
			.optional(),
		foreground: z
			.string()
			.regex(/^#[0-9a-f]{6}$/i)
			.optional(),
		accent: z
			.string()
			.regex(/^#[0-9a-f]{6}$/i)
			.optional(),
		footer: z.string().max(300).optional(),
		slideNumbers: z.boolean().optional(),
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

export const OS_PRESENTATION_MAX_LAYOUTS = 24;
export const OsPresentationLayoutSchema = z.object({
	id: z.string().min(1).max(80),
	name: z.string().trim().min(1).max(120),
	placeholders: presentationElementObject
		.pick({
			id: true,
			x: true,
			y: true,
			width: true,
			height: true,
			text: true,
			style: true,
		})
		.extend({
			type: z.enum(["title", "text", "sectionLabel", "subtitle", "bullet"]),
		})
		.array()
		.max(16)
		.refine(
			(rows) => new Set(rows.map((row) => row.id)).size === rows.length,
			"Placeholder IDs must be unique",
		),
});
export type OsPresentationLayout = z.infer<typeof OsPresentationLayoutSchema>;

export const OsPresentationBrandSchema = z.object({
	theme: OsPresentationThemeSchema.optional(),
	logo: OsPresentationLogoSchema.optional(),
	layouts: OsPresentationLayoutSchema.array()
		.max(OS_PRESENTATION_MAX_LAYOUTS)
		.refine(
			(rows) => new Set(rows.map((row) => row.id)).size === rows.length,
			"Layout IDs must be unique",
		)
		.optional(),
});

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
	layouts: OsPresentationBrandSchema.shape.layouts,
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
	skipped: skippedSlide.describe(
		"True skips this slide when presenting, printing or exporting to PDF. False shows it. Omit on replace to keep the previous setting.",
	),
	layoutId: z
		.string()
		.min(1)
		.max(80)
		.optional()
		.describe(
			"A saved layout ID from the deck or selected look. Use it to fill the layout's placeholders rather than positioning text on the canvas.",
		),
	placeholderText: z
		.array(
			z.object({
				id: z.string().min(1).max(80),
				text: z.string().max(OS_SLIDE_MAX_TEXT_CHARS),
			}),
		)
		.max(16)
		.optional()
		.describe(
			"Text keyed by placeholder ID from layoutId. Empty text leaves a slot blank. If omitted, title fills the first title slot and bullets fill the first bullet or body slot.",
		),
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
			"Optional visual overrides. With layoutId, elements are additional visuals; without it, a supplied list replaces the generated canvas elements.",
		),
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe(
			"Speaker notes; omitted when the caller has none to set, matching OsPresentationSlideSchema. A replace that omits it clears the slide notes.",
		),
});

export const OsPresentationLookSummarySchema = z.object({
	id: z.string(),
	title: z.string(),
	layouts: z.array(
		z.object({
			id: z.string(),
			name: z.string(),
			placeholders: z.array(
				z.object({
					id: z.string(),
					type: z.string(),
					prompt: z.string().optional(),
					width: z.number(),
					height: z.number(),
				}),
			),
		}),
	),
});

export const OsPresentationLayoutWarningSchema = z.object({
	slide: z.number().int().positive().describe("One-based slide number"),
	elementId: z.string(),
	placeholderId: z.string().optional(),
	kind: z.enum(["text_overflow", "overlap"]),
	overlapsWith: z.string().optional(),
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

/** One slide of a OS presentation output. */
export const OsPresentationSlideSchema = z.object({
	title: z.string().max(300),
	bullets: z.array(z.string().max(2_000)).max(30).default([]),
	skipped: skippedSlide,
	notes: z
		.string()
		.max(OS_SLIDE_MAX_TEXT_CHARS)
		.optional()
		.describe("Speaker notes; omitted when the author added none"),
});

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
