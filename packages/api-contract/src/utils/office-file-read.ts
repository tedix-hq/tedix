/**
 * Reads uploaded spreadsheets, Word documents and slide decks into plain
 * structures: rows per sheet, headings/paragraphs/tables, and slide text.
 *
 * Office files are zips of XML parts. The zip is read and inflated with
 * the platform's own `DecompressionStream("deflate-raw")`, which Workers,
 * browsers and Node all provide, and the XML goes through a small tokenizer
 * so the same code runs in the API, the workspace object and the
 * browser without a parsing dependency. XLSX keeps frozen panes, supported
 * date and currency formats, and supported native charts with source ranges.
 * Editable copies can opt into Word runs and embedded pictures; text extracts
 * do not inflate picture parts.
 */

import type { OfficeColorRule } from "./office-xlsx-color-rules";
import type {
	ImportedExcelComment,
	WordCommentReview,
} from "../schemas/os-output-comments";
import type { OsDocumentAppearance } from "../schemas/os-output-document";
import type {
	OsWorkbookCellFormat,
	OsWorkbookChart,
	OsWorkbookSheet,
} from "../schemas/os-output-workbook";
import type {
	OsPresentationElement,
	OsPresentationLogo,
	OsPresentationTheme,
	OsSlideChart,
} from "../schemas/os-output-presentation";
import type { DocumentField } from "./os-document-template";
import { readCsv } from "./office-csv";
import type { OfficeFileFormat } from "./office-file-format";
import { readDocx, readPptx } from "./office-docx-pptx";
import { readXlsx } from "./office-xlsx";
import { ZipReader } from "./office-zip";

export type OfficeCell = string | number | boolean | null;
export type OfficeChart = Omit<OsWorkbookChart, "id">;

export interface OfficeSheet {
	name: string;
	/** Row-major values from A1. Numeric dates use Excel's 1900 date system. */
	rows: OfficeCell[][];
	/** Formulas without the leading `=`. For an editable copy, names are resolved. */
	formulas: Array<{ row: number; column: number; formula: string }>;
	links?: Array<{ row: number; column: number; target: string | null }>;
	/** Merges addressed by their top-left cell; span is the width. */
	columnSpans?: Array<{
		row: number;
		column: number;
		span: number;
		rowSpan?: number;
	}>;
	cellFormats?: Array<{
		row: number;
		column: number;
		format: OsWorkbookCellFormat;
	}>;
	frozenRows?: number;
	frozenColumns?: number;
	columnWidths?: Record<number, number>;
	defaultColumnWidth?: number;
	rowHeights?: number[];
	hidden?: OsWorkbookSheet["hidden"];
	hiddenRows?: number[];
	hiddenColumns?: number[];
	filter?: OsWorkbookSheet["filter"];
	charts?: OfficeChart[];
	pictures?: OsWorkbookSheet["pictures"];
	comments?: ImportedExcelComment[];
	commentDetailsLost?: boolean;
	colorRules?: OfficeColorRule[];
	choiceLists?: OsWorkbookSheet["choiceLists"];
}

export interface OfficePicture {
	src: string;
	width: number;
	height: number;
	alt?: string;
}

export type OfficeWordMark =
	| "bold"
	| "italic"
	| "underline"
	| "strike"
	| "superscript"
	| "subscript"
	| `color:#${string}`
	| `highlight:#${string}`
	/** A font other than the one the line has in the copy. */
	| `font:${string}`
	/** In pixels, where it differs from the size of the line's style. */
	| `size:${number}`;

interface OfficeWordAuthor {
	author: string;
	at?: string;
}
/**
 * Who inserted, deleted or formatted something, with Word's tracked changes
 * on. Formatted words say which marks they had, and a line its heading level.
 */
export interface OfficeWordChange {
	insert?: OfficeWordAuthor;
	delete?: OfficeWordAuthor;
	format?: OfficeWordAuthor & {
		marks?: OfficeWordMark[];
		level?: number | null;
	};
}

export type OfficeWordPart = { change?: OfficeWordChange } & (
	| {
			type: "text";
			text: string;
			marks?: OfficeWordMark[];
			/** null keeps the label of a link whose destination was left out. */
			href?: string | null;
			/** The text is the name of an empty template field of this kind. */
			field?: DocumentField["kind"];
	  }
	| { type: "commentBoundary"; id: string; review?: WordCommentReview }
	| { type: "footnote"; text: string }
	| { type: "pageBreak" }
	| { type: "picture"; picture: OfficePicture }
);

/** `change` is about the break before a line, or about a whole table. */
export type OfficeDocumentBlock = { change?: OfficeWordChange } & (
	| ({
			parts?: OfficeWordPart[];
			align?: "center" | "right" | "justify";
			/** Word's "Caption" style. */
			caption?: true;
	  } & (
			| {
					type: "heading";
					level: 1 | 2 | 3 | 4;
					text: string;
					/** Word's "Title" style. */
					title?: true;
					beforeTwips?: number;
					afterTwips?: number;
			  }
			| {
					type: "paragraph";
					text: string;
					/** A native list item. Its preview label is not part of its text runs. */
					list?: { id: string; level: number; label: string; number?: number };
					quote?: true;
			  }
	  ))
	/** Word's table of contents, which lists the headings by itself. */
	| {
			type: "tableOfContents";
			text: string;
			parts?: undefined;
	  }
	| {
			type: "table";
			rows: string[][];
			columnSpans?: number[][];
			columnWidths?: number[];
			cellFills?: Array<{ row: number; column: number; color: string }>;
			/** Rows that are new or go; a whole table says it in `change`. */
			rowChanges?: Array<{ row: number; change: OfficeWordChange }>;
			/** The same for the cells of a column. */
			cellChanges?: Array<{
				row: number;
				column: number;
				change: OfficeWordChange;
			}>;
			richCells?: Array<{
				row: number;
				column: number;
				parts: OfficeWordPart[];
			}>;
	  }
);

export interface OfficeSlide {
	title: string;
	titleLink?: string;
	titleText?: string;
	text: string[];
	linkedText?: { text: string; link?: string }[];
	skipped?: boolean;
	background?: string;
	tables?: string[][][];
	notes?: string;
	pictures?: (OfficePicture & { link?: string })[];
	charts?: OsSlideChart[];
	/** Only populated for editable copies with usable slide coordinates. */
	elements?: OsPresentationElement[];
}

export type OfficeFileContent = {
	truncated: boolean;
	chartWarnings?: string[];
	/** Counts of features that the editable copy cannot retain. */
	copyLosses?: Partial<
		Record<
			| "comments"
			/** Places with hidden text in Word, or hidden shapes on slides. */
			| "hidden"
			| "textBoxes"
			| "endnotes"
			| "insertions"
			| "deletions"
			| "formatting"
			| "headers"
			| "headerLayout"
			| "watermarks"
			| "footers"
			| "firstPageFooter"
			| "pageTotals"
			| "footerLayout"
			| "mixedPageOrientation"
			| "mergedRanges"
			| "pictures"
			| "charts"
			| "textFormats"
			| "namedFormulas"
			/** Formulas Tedix cannot calculate; their cells keep the saved value. */
			| "uncalculated"
			| "filters"
			| "conditionalFormats"
			| "validationRules"
			| "tables"
			| "backgrounds"
			| "listItems"
			| "bookmarkLinks"
			| "unsupportedLinks"
			| "links"
			| "smartArtDrawings"
			| "videos"
			| "sounds"
			| "animations"
			| "slideLayouts"
			| "slideContent"
			| "equations"
			/** Word fields that no longer update, such as a table total. */
			| "fields"
			/** Word tables, whose colors and borders are not copied. */
			| "tableStyles"
			| "cellBorders"
			| "cellFonts"
			| "cellTextStyles"
			| "rowColumnStyles"
			/** Cells with a number format of their own, such as 0 "pcs". */
			| "numberFormats",
			number
		>
	>;
} & (
	| {
			kind: "sheet";
			format: "csv" | "xlsx";
			sheets: OfficeSheet[];
			unsupportedFilters?: string[];
			cellPicturesOmitted?: boolean;
			/** Functions and references behind `uncalculated`, to name to people. */
			uncalculatedParts?: string[];
	  }
	| {
			kind: "document";
			format: "docx";
			blocks: OfficeDocumentBlock[];
			wordAppearance?: Pick<
				OsDocumentAppearance,
				"look" | "footer" | "pageNumbers"
			>;
			wordRevisions?:
				| {
						previousBlocks: OfficeDocumentBlock[];
						/** With both the inserted and the deleted text; for a copy. */
						trackedBlocks?: OfficeDocumentBlock[];
				  }
				| "requiresWord";
	  }
	| {
			kind: "slides";
			format: "pptx";
			slides: OfficeSlide[];
			slideBrand?: {
				theme?: OsPresentationTheme;
				logo?: OsPresentationLogo;
			};
	  }
);

/** Parsing stops here; larger files are read up to the limit and marked truncated. */
export const OFFICE_READ_LIMITS = {
	rows: 50_000,
	columns: 702,
	sheets: 32,
	blocks: 10_000,
	slides: 500,
	/** Total bytes inflated from one file, so a small zip cannot expand without bound. */
	inflatedBytes: 64 * 1024 * 1024,
};

export async function readOfficeFile(
	bytes: Uint8Array,
	format: OfficeFileFormat,
	{
		forEditableCopy = false,
		reviewWordChanges = false,
		includeWordFormatting = false,
		includeSheetPictures = false,
	}: {
		forEditableCopy?: boolean;
		includeWordFormatting?: boolean;
		includeSheetPictures?: boolean;
		/** Only for a review surface with access to the original Word file. */
		reviewWordChanges?: boolean;
	} = {},
): Promise<OfficeFileContent> {
	if (format === "csv") return readCsv(bytes, OFFICE_READ_LIMITS);
	const zip = new ZipReader(bytes, OFFICE_READ_LIMITS.inflatedBytes);
	if (format === "xlsx")
		return readXlsx(
			zip,
			OFFICE_READ_LIMITS,
			forEditableCopy,
			includeSheetPictures || forEditableCopy,
		);
	if (format === "docx")
		return readDocx(
			zip,
			OFFICE_READ_LIMITS,
			forEditableCopy,
			reviewWordChanges,
			forEditableCopy || includeWordFormatting,
		);
	return readPptx(zip, OFFICE_READ_LIMITS, forEditableCopy);
}
