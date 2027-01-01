// Only the local API build includes a PDF reader.
export const localPdfReader:
	| typeof import("./local-pdf-reader").localPdfReader
	| null = null;
