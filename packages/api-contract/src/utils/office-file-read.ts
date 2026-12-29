/**
 * Reads uploaded spreadsheets, Word documents and slide decks into plain
 * structures: rows per sheet, headings/paragraphs/tables, and slide text.
 *
 * Office files are zips of XML parts. The zip is read and inflated with
 * the platform's own `DecompressionStream("deflate-raw")`, which Workers,
 * browsers and Node all provide, and the XML goes through a small tokenizer
 * so the same code runs in the API, the workspace object and the
 * browser without a parsing dependency. XLSX keeps frozen panes, supported
 * currency formats, and supported native charts with their source ranges.
 * Editable copies can opt into Word runs and embedded pictures; text extracts
 * do not inflate picture parts.
 */

import type { OsWorkbookCellFormat } from "../schemas/os-output-workbook";
import { readCsv } from "./office-csv";
import { readDocx, readPptx } from "./office-docx-pptx";
import { readXlsx } from "./office-xlsx";
import { ZipReader } from "./office-zip";

export type OfficeFileFormat = "csv" | "xlsx" | "docx" | "pptx";
export type OfficeCell = string | number | boolean | null;
export type OfficeChartType = "line" | "area" | "pie" | "stackedBar";

export interface OfficeChart {
	type: OfficeChartType;
	range: string;
	title: string;
	xAxisTitle: string;
	yAxisTitle: string;
	legend: boolean;
	firstRowHeaders: boolean;
	firstColLabels: boolean;
	smooth: boolean;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface OfficeSheet {
	name: string;
	/** Row-major values; row 0 is spreadsheet row 1, column 0 is column A. */
	rows: OfficeCell[][];
	/** Formulas as written in the file, without the leading `=`. */
	formulas: Array<{ row: number; column: number; formula: string }>;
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

export type OfficeWordPart =
	| { type: "text"; text: string; bold?: true }
	| { type: "pageBreak" }
	| { type: "picture"; picture: OfficePicture };

export type OfficeDocumentBlock =
	| ({ parts?: OfficeWordPart[]; comments?: OfficeWordComment[] } & (
			| { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
			| { type: "paragraph"; text: string }
	  ))
	| { type: "table"; rows: string[][] };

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
}

export type OfficeFileContent = {
	truncated: boolean;
	/** Counts of features that the editable copy cannot retain. */
	copyLosses?: Partial<
		Record<
			| "comments"
			| "footnotes"
			| "endnotes"
			| "insertions"
			| "deletions"
			| "headers"
			| "footers"
			| "mergedRanges"
			| "pictures"
			| "charts"
			| "tables"
			| "backgrounds"
			| "dates"
			| "listItems"
			| "animations",
			number
		>
	>;
} & (
	| { kind: "sheet"; format: "csv" | "xlsx"; sheets: OfficeSheet[] }
	| { kind: "document"; format: "docx"; blocks: OfficeDocumentBlock[] }
	| { kind: "slides"; format: "pptx"; slides: OfficeSlide[] }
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
	{ forEditableCopy = false }: { forEditableCopy?: boolean } = {},
): Promise<OfficeFileContent> {
	if (format === "csv") return readCsv(bytes, OFFICE_READ_LIMITS);
	const zip = new ZipReader(bytes, OFFICE_READ_LIMITS.inflatedBytes);
	if (format === "xlsx")
		return readXlsx(zip, OFFICE_READ_LIMITS, forEditableCopy);
	if (format === "docx")
		return readDocx(zip, OFFICE_READ_LIMITS, forEditableCopy);
	return readPptx(zip, OFFICE_READ_LIMITS, forEditableCopy);
}
