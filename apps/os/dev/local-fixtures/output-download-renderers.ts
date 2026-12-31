// Loaded by Vite's server module runner, which resolves the writers' TS imports.
import {
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_MIB_LIMIT,
	OutputZipSelectionSchema,
} from "@tedix/api-contract/schemas/os-output-bulk";
import {
	OS_OUTPUT_EXPORT_FORMAT_KINDS,
	OsOutputExportFormatSchema,
} from "@tedix/api-contract/schemas/os-output-content";
import { readableDocument } from "@tedix/api-contract/utils/os-document-template";
import { renderOsDocumentMarkdown } from "@tedix/api-contract/utils/os-output-markdown";
import { createZip } from "../../../api/src/lib/ooxml/zip";
import { buildOsSheetCsv } from "../../../api/src/lib/os-output-csv";
import { renderOsOutputHtml } from "../../../api/src/lib/os-output-html";
import { buildOsOutputOfficeExport } from "../../../api/src/lib/os-output-office";

export const outputDownloadRenderers = {
	OutputZipSelectionSchema,
	OS_OUTPUT_ZIP_FILE_LIMIT,
	OS_OUTPUT_ZIP_MIB_LIMIT,
	OS_OUTPUT_EXPORT_FORMAT_KINDS,
	OsOutputExportFormatSchema,
	readableDocument,
	renderOsDocumentMarkdown,
	createZip,
	buildOsSheetCsv,
	renderOsOutputHtml,
	buildOsOutputOfficeExport,
};
