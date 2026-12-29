import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { promisify } from "node:util";
import type { FolderPicture } from "@tedix/api-contract/schemas/local-folder";

/**
 * Pictures, PDFs and Word files of the chosen folder, read with what macOS
 * brings along. The checked path is always an argument, never part of a script.
 */

const run = promisify(execFile);
const TIMEOUT_MS = 15_000;
const TEXT_BYTES = 2 * 1024 * 1024;
/** Enough to read a receipt, small enough for a model on this Mac. */
const PICTURE_SIDE = 1_200;

const PICTURES = new Set(
	".bmp .gif .heic .heif .jpeg .jpg .png .tif .tiff .webp".split(" "),
);
const WORD = new Set([".doc", ".docx", ".odt", ".rtf"]);

/** The PDF's text by page, or "" when it has none, as a scan. */
const PDF_TEXT = `
function run(args) {
	ObjC.import("PDFKit");
	const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
	if (doc.isNil()) throw Error("broken");
	if (doc.isLocked) throw Error("locked");
	const pages = [];
	let found = false;
	for (let i = 0; i < doc.pageCount; i++) {
		const text = (ObjC.unwrap(doc.pageAtIndex(i).string) || "").trim();
		found = found || text !== "";
		pages.push("## Page " + (i + 1) + "\\n" + (text || "(no text)"));
	}
	return JSON.stringify({ pages: doc.pageCount, text: found ? pages.join("\\n") : "" });
}`;

/** Draws one page of a PDF into a file. */
const PDF_PAGE = `
function run(args) {
	ObjC.import("PDFKit");
	ObjC.import("AppKit");
	const doc = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(args[0]));
	const side = Number(args[3]);
	const page = doc.pageAtIndex(Number(args[2]) - 1);
	page.thumbnailOfSizeForBox($.NSMakeSize(side, side), $.kPDFDisplayBoxCropBox)
		.TIFFRepresentation.writeToFileAtomically(args[1], true);
}`;

const script = (source: string, ...args: string[]) =>
	run("/usr/bin/osascript", ["-l", "JavaScript", "-e", source, ...args], {
		timeout: TIMEOUT_MS,
		maxBuffer: TEXT_BYTES,
	});

export type FolderMedia = { text: string } | { picture: FolderPicture };

async function withScratch<T>(use: (folder: string) => Promise<T>) {
	const folder = await mkdtemp(join(tmpdir(), "tedix-picture-"));
	try {
		return await use(folder);
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
}

const jpeg = (file: string): Promise<FolderPicture> =>
	withScratch(async (scratch) => {
		const target = join(scratch, "picture.jpg");
		const { stdout } = await run(
			"/usr/bin/sips",
			["-g", "pixelWidth", "-g", "pixelHeight", file],
			{ timeout: TIMEOUT_MS },
		);
		const sides = [...stdout.matchAll(/pixel\w+: (\d+)/g)].map(([, side]) =>
			Number(side),
		);
		if (!sides.length) throw new Error("Not a picture.");
		await run(
			"/usr/bin/sips",
			[
				...["-s", "format", "jpeg", "-s", "formatOptions", "70"],
				...(Math.max(...sides) > PICTURE_SIDE
					? ["-Z", String(PICTURE_SIDE)]
					: []),
				file,
				...["--out", target],
			],
			{ timeout: TIMEOUT_MS },
		);
		return {
			mimeType: "image/jpeg",
			data: (await readFile(target)).toString("base64"),
		};
	});

async function pdf(
	path: string,
	target: string,
	page: number | undefined,
): Promise<FolderMedia> {
	const { stdout } = await script(PDF_TEXT, target).catch((error: unknown) => {
		throw new Error(
			String(error).includes("locked")
				? `${path} is locked with a password, so it cannot be read here.`
				: `${path} could not be read. It may be damaged or have too much text.`,
		);
	});
	const { pages, text } = JSON.parse(stdout) as { pages: number; text: string };
	if (text && page === undefined) return { text };
	const wanted = page ?? 1;
	if (!Number.isInteger(wanted) || wanted < 1 || wanted > pages)
		throw new Error(`${path} has ${pages} pages.`);
	return withScratch(async (scratch) => {
		const drawn = join(scratch, "page.tiff");
		await script(PDF_PAGE, target, drawn, String(wanted), String(PICTURE_SIDE));
		return {
			picture: {
				...(await jpeg(drawn)),
				note: `This is page ${wanted} of ${pages} as a picture.${text ? "" : " The PDF has no text of its own; it is probably a scan."}${wanted < pages ? ` Read the next with page: ${wanted + 1}.` : ""}`,
			},
		};
	});
}

/** What a file that is not text shows, or undefined when it is read as text. */
export async function folderMedia(
	path: string,
	target: string,
	page?: number,
): Promise<FolderMedia | undefined> {
	const type = extname(target).toLowerCase();
	if (type === ".pdf") return pdf(path, target, page);
	if (PICTURES.has(type))
		return {
			picture: await jpeg(target).catch(() => {
				throw new Error(`${path} could not be opened as a picture.`);
			}),
		};
	if (!WORD.has(type)) return;
	const { stdout } = await run(
		"/usr/bin/textutil",
		["-convert", "txt", "-stdout", target],
		{ timeout: TIMEOUT_MS, maxBuffer: TEXT_BYTES },
	).catch(() => {
		throw new Error(`The text of ${path} could not be read.`);
	});
	return { text: stdout };
}
