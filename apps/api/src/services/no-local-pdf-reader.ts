import type { PdfToMarkdown } from "../lib/workspace-files";

// Only the local API build includes a PDF reader.
export const localPdfReader: PdfToMarkdown | null = null;
