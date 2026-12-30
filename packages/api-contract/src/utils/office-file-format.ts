export type OfficeFileFormat = "csv" | "xlsx" | "docx" | "pptx";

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

/** Starts the tag of a Word content control that stands for a template field. */
export const WORD_FIELD_TAG = "tedix-field:";

/** Identifies the document's own footer line when a company look puts it at the top. */
export const WORD_FOOTER_BOOKMARK = "_TedixDocumentFooter";
