import { computer } from "./computer";
import { laneCommand } from "./lane-command";

// Use the Mac's built-in PDFKit. The validated absolute path is an argument,
// never part of the script. Keep the same decoded byte budget as a text read.
const extract = `
function run(args) {
	ObjC.import("PDFKit");
	const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
	if (doc.isNil()) throw Error("Cannot open PDF");
	if (doc.isLocked) throw Error("Locked PDF");
	if (!doc.allowsCopying) throw Error("Copying disabled");
	const pages = [];
	let length = 0;
	let hasText = false;
	for (let i = 0; i < doc.pageCount; i++) {
		const text = ObjC.unwrap(doc.pageAtIndex(i).string) || "";
		if (text.trim()) hasText = true;
		const page = "## Page " + (i + 1) + "\\n" + (text.trim() || "(No readable text on this page.)");
		length += page.length + 1;
		if (length > Number(args[1])) throw Error("Text limit");
		pages.push(page);
	}
	return hasText ? pages.join("\\n") : "";
}`;

export async function readMacPdf(file: string, maxBuffer: number) {
	const result = await laneCommand(
		"/usr/bin/osascript",
		["-l", "JavaScript", "-e", extract, file, String(maxBuffer)],
		{ timeout: 15_000, maxBuffer },
	);
	if (result.status !== 0) {
		if (
			result.stderr.includes("Text limit") ||
			result.error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
		)
			throw new Error(
				"Extracted PDF text exceeds 2 MiB. Split the PDF into smaller files.",
			);
		if (
			result.stderr.includes("Locked PDF") ||
			result.stderr.includes("Copying disabled")
		)
			throw new Error("This PDF is locked or restricts text extraction.");
		throw new Error(`This ${computer} could not extract text from the PDF.`);
	}
	if (!result.stdout.trim())
		throw new Error("This PDF has no readable text. It may need OCR.");
	return result.stdout;
}
