import * as z from "zod";
import { type JsonValue, JsonValueSchema } from "./common";
import { WorkspaceFileReferenceSchema } from "./workspace-files";
import { OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS } from "../utils/os-output-assets";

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
	z
		.object({ type: z.literal("tableOfContents") })
		.describe("Lists the document's headings and updates itself"),
	WorkspaceFileReferenceSchema.extend({
		type: z.literal("workspaceFile"),
		name: z.string().trim().min(1).max(200).optional(),
	}),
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

const lookColor = z.string().regex(/^#[0-9a-f]{6}$/i, "Use a color as #rrggbb");
const lookFont = z
	.string()
	.trim()
	.min(1)
	.max(120)
	.regex(/^[\p{L}\p{N} ,'"_-]+$/u, "Use the name of a font");

export const OS_LETTERHEAD_MAX_CHARS = 600;
export const OS_LETTERHEAD_LOGO_MIN_WIDTH = 24;
export const OS_LETTERHEAD_LOGO_MAX_WIDTH = 400;

/** A company's look: what every page of its letters and offers has in common. */
export const OsDocumentLookSchema = z
	.object({
		logo: z
			.object({
				src: z
					.string()
					.max(OS_OUTPUT_EMBEDDED_IMAGE_MAX_CHARS)
					.regex(/^(?:data:image\/|tedix-asset:|https:\/\/)/i)
					.describe(
						"Logo image: a `tedix-asset:<sha256>` reference or an embedded data:image URL, stored with the file on save. Use PNG or JPEG for Word",
					),
				width: z
					.number()
					.int()
					.min(OS_LETTERHEAD_LOGO_MIN_WIDTH)
					.max(OS_LETTERHEAD_LOGO_MAX_WIDTH)
					.default(140),
				position: z.enum(["left", "center", "right"]).default("left"),
			})
			.strict()
			.optional()
			.describe("Printed at the top of the first page"),
		letterhead: z
			.string()
			.trim()
			.max(OS_LETTERHEAD_MAX_CHARS)
			.optional()
			.describe("Company name and address beside the logo, one line each"),
		footer: z
			.array(z.string().trim().max(400))
			.max(3)
			.optional()
			.describe(
				"Up to three columns at the bottom of every page, such as address, register and bank details. Lines are separated by a line break",
			),
		font: lookFont
			.optional()
			.describe("Font of the text; omitted for the document's typeface"),
		headingFont: lookFont
			.optional()
			.describe("Font of the headings; omitted for the font of the text"),
		size: z
			.number()
			.min(10)
			.max(24)
			.optional()
			.describe("Text size in pixels; 16 is 12 points in Word"),
		color: lookColor.optional().describe("Color of the text"),
		headingColor: lookColor.optional(),
		accentColor: lookColor
			.optional()
			.describe("Color of links and of the lines around the letterhead"),
		headings: z
			.array(
				z
					.object({
						size: z.number().min(10).max(72).optional(),
						bold: z.boolean().optional(),
						italic: z.boolean().optional(),
					})
					.strict(),
			)
			.max(3)
			.optional()
			.describe("Size in pixels and style of heading 1, 2 and 3, in order"),
		margins: z
			.object({
				top: z.number().min(5).max(60),
				right: z.number().min(5).max(60),
				bottom: z.number().min(5).max(60),
				left: z.number().min(5).max(60),
			})
			.strict()
			.optional()
			.describe("Page margins in millimeters; omitted for 20 on every side"),
		orientation: z
			.enum(["portrait", "landscape"])
			.optional()
			.describe(
				"Page orientation for the whole document in print, PDF and Word",
			),
	})
	.strict();

export const OsDocumentAppearanceSchema = z
	.object({
		look: OsDocumentLookSchema.optional().describe(
			"The company's look: letterhead, footer, fonts, colors, margins and page orientation",
		),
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
				"One line printed small at the bottom of every page after the first in print, PDF and Word; omitted for no page footer",
			),
		pageNumbers: z
			.boolean()
			.optional()
			.describe(
				"Print the page number at the bottom right of every page in print, PDF and Word",
			),
	})
	.strict();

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

export type OsDocumentBlock = z.infer<typeof OsDocumentBlockSchema>;
export type OsDocumentLook = z.infer<typeof OsDocumentLookSchema>;
export type OsDocumentAppearance = z.infer<typeof OsDocumentAppearanceSchema>;
export type OsRichTextDocument = z.infer<typeof OsRichTextDocumentSchema>;
