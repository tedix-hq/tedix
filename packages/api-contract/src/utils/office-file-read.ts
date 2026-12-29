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

import type {
	OsWorkbookCellFormat,
	OsWorkbookChart,
} from "../schemas/os-output-workbook";
import type {
	OsPresentationLogo,
	OsPresentationTheme,
	OsSlideChart,
} from "../schemas/os-output-presentation";
import { readCsv } from "./office-csv";
import { readDocx, readPptx } from "./office-docx-pptx";
import { readXlsx } from "./office-xlsx";
import { ZipReader } from "./office-zip";

export type OfficeFileFormat = "csv" | "xlsx" | "docx" | "pptx";
export type OfficeCell = string | number | boolean | null;
export type OfficeChart = Omit<OsWorkbookChart, "id">;

export interface OfficeSheet {
	name: string;
	/** Row-major values from A1. Numeric dates use Excel's 1900 date system. */
	rows: OfficeCell[][];
	/** Formulas as written in the file, without the leading `=`. */
	formulas: Array<{ row: number; column: number; formula: string }>;
	/** Horizontal merges, addressed by their top-left cell. */
	columnSpans?: Array<{ row: number; column: number; span: number }>;
	cellFormats?: Array<{
		row: number;
		column: number;
		format: OsWorkbookCellFormat;
	}>;
	frozenRows?: number;
	frozenColumns?: number;
	charts?: OfficeChart[];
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
	| { type: "text"; text: string; marks?: OfficeWordMark[] }
	| { type: "footnote"; text: string }
	| { type: "pageBreak" }
	| { type: "picture"; picture: OfficePicture }
);

/** `change` is about the break before a line, or about a whole table. */
export type OfficeDocumentBlock = { change?: OfficeWordChange } & (
	| ({
			parts?: OfficeWordPart[];
			comments?: OfficeWordComment[];
			align?: "center" | "right" | "justify";
			/** Word's "Caption" style. */
			caption?: true;
	  } & (
			| { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
			| {
					type: "paragraph";
					text: string;
					/** Native decimal list item. The label is in text, but not in parts. */
					ordered?: { id: string; number: number };
			  }
	  ))
	/** Word's table of contents, which lists the headings by itself. */
	| {
			type: "tableOfContents";
			text: string;
			parts?: undefined;
			comments?: undefined;
	  }
	| {
			type: "table";
			rows: string[][];
			columnSpans?: number[][];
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

export interface OfficeWordComment {
	authorName: string;
	body: string;
	from: number;
	to: number;
	/** Paragraph text in which the range was read. */
	sourceText: string;
}

export interface OfficeSlide {
	title: string;
	text: string[];
	background?: string;
	tables?: string[][][];
	notes?: string;
	pictures?: OfficePicture[];
	charts?: OsSlideChart[];
}

export type OfficeFileContent = {
	truncated: boolean;
	chartWarnings?: string[];
	/** Counts of features that the editable copy cannot retain. */
	copyLosses?: Partial<
		Record<
			| "comments"
			| "endnotes"
			| "insertions"
			| "deletions"
			| "formatting"
			| "headers"
			| "footers"
			| "firstPageFooter"
			| "pageTotals"
			| "footerLayout"
			| "mergedRanges"
			| "pictures"
			| "charts"
			| "textFormats"
			| "filters"
			| "hiddenRanges"
			| "conditionalFormats"
			| "tables"
			| "backgrounds"
			| "listItems"
			| "animations",
			number
		>
	>;
} & (
	| { kind: "sheet"; format: "csv" | "xlsx"; sheets: OfficeSheet[] }
	| {
			kind: "document";
			format: "docx";
			blocks: OfficeDocumentBlock[];
			wordAppearance?: { footer?: string; pageNumbers?: boolean };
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

const EXTENSIONS: Record<string, OfficeFileFormat> = {
	csv: "csv",
	tsv: "csv",
	xlsx: "xlsx",
	xlsm: "xlsx",
	docx: "docx",
	pptx: "pptx",
};
const MIME_TYPES: Record<string, OfficeFileFormat> = {
	"text/csv": "csv",
	"text/tab-separated-values": "csv",
	"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx",
	"application/vnd.ms-excel.sheet.macroenabled.12": "xlsx",
	"application/vnd.openxmlformats-officedocument.wordprocessingml.document":
		"docx",
	"application/vnd.openxmlformats-officedocument.presentationml.presentation":
		"pptx",
};

/** The readable format of a file by its name, then its declared type; null when unsupported. */
export function officeFileFormat(
	filename: string,
	mimeType?: string,
): OfficeFileFormat | null {
	const extension = /\.([a-z0-9]+)$/i.exec(filename)?.[1]?.toLowerCase();
	return (
		(extension ? EXTENSIONS[extension] : undefined) ??
		(mimeType ? MIME_TYPES[mimeType.toLowerCase()] : undefined) ??
		null
	);
}

export async function readOfficeFile(
	bytes: Uint8Array,
	format: OfficeFileFormat,
	{
		forEditableCopy = false,
		reviewWordChanges = false,
		includeWordFormatting = false,
	}: {
		forEditableCopy?: boolean;
		includeWordFormatting?: boolean;
		/** Only for a review surface with access to the original Word file. */
		reviewWordChanges?: boolean;
	} = {},
): Promise<OfficeFileContent> {
	if (format === "csv") return readCsv(bytes, OFFICE_READ_LIMITS);
	const zip = new ZipReader(bytes, OFFICE_READ_LIMITS.inflatedBytes);
	if (format === "xlsx")
		return readXlsx(zip, OFFICE_READ_LIMITS, forEditableCopy);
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
