import type { ChatImportTranscript } from "@tedix/api-contract/schemas/chat-import";
import { chatExportEntry } from "@tedix/api-contract/utils/chat-import-file";
import { isZip, zipConversations } from "./chat-export-zip";

type ExportRange = { start: number; end: number };
export type ChatExportRow = ExportRange & { title: string; updatedAt?: string };
export type ChatExportRequest = { file: Blob; range?: ExportRange };
export type ChatExportResult =
	/** `file` is what the rows point into, when that is not the chosen file. */
	| { rows: ChatExportRow[]; file?: Blob }
	| { transcripts: ChatImportTranscript[]; oneChat?: true };
export type ChatExportResponse = ChatExportResult | { error: string };

const CHUNK_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 96 * 1024 * 1024;
const INVALID_JSON =
	"Choose the .zip of your ChatGPT or Claude export, or the conversations JSON file inside it.";
const UNSUPPORTED_JSON =
	"This JSON file has no supported conversations. Choose a conversations JSON file from your export.";

function isWhitespace(byte: number) {
	return byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;
}

// JSON syntax uses ASCII bytes. Keep byte offsets so a later preview can read
// just the selected conversation, including when UTF-8 spans a chunk boundary.
async function* conversationRanges(
	file: Blob,
): AsyncGenerator<{ range: ExportRange; buffered?: Uint8Array<ArrayBuffer> }> {
	let openedArray = false;
	let closedArray = false;
	let afterComma = false;
	let start: number | undefined;
	let depth = 0;
	let inString = false;
	let escaped = false;

	for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
		const bytes = new Uint8Array(
			await file.slice(offset, offset + CHUNK_BYTES).arrayBuffer(),
		);
		let first = 0;
		if (!offset && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
			first = 3;
		for (let index = first; index < bytes.length; index++) {
			const byte = bytes[index]!;
			const position = offset + index;
			if (!openedArray) {
				if (isWhitespace(byte)) continue;
				if (byte !== 0x5b) {
					yield { range: { start: position, end: file.size } };
					return;
				}
				openedArray = true;
				continue;
			}
			if (closedArray) {
				if (!isWhitespace(byte)) throw new Error(INVALID_JSON);
				continue;
			}
			if (inString) {
				if (escaped) escaped = false;
				else if (byte === 0x5c) escaped = true;
				else if (byte === 0x22) inString = false;
				continue;
			}
			if (depth === 0 && (byte === 0x2c || byte === 0x5d)) {
				if (start !== undefined) {
					yield {
						range: { start, end: position },
						buffered:
							start >= offset
								? bytes.subarray(start - offset, index)
								: undefined,
					};
				} else if (byte === 0x2c || afterComma) throw new Error(INVALID_JSON);
				start = undefined;
				afterComma = byte === 0x2c;
				closedArray = !afterComma;
				continue;
			}
			if (start === undefined && !isWhitespace(byte)) start = position;
			if (byte === 0x22) inString = true;
			else if (byte === 0x7b || byte === 0x5b) depth++;
			else if (byte === 0x7d || byte === 0x5d) depth--;
			if (depth < 0) throw new Error(INVALID_JSON);
		}
	}
	if (!closedArray) throw new Error(INVALID_JSON);
}

async function readEntry(
	file: Blob,
	{ start, end }: ExportRange,
	buffered?: Uint8Array<ArrayBuffer>,
) {
	if (end - start > MAX_ENTRY_BYTES)
		throw new Error(
			"One entry in this export is over 96 MB. Choose another conversations JSON file from the export, or use a local JSON editor to save the conversation you want in its own file under 96 MB.",
		);
	const bytes = buffered ?? (await file.slice(start, end).arrayBuffer());
	let data: unknown;
	try {
		data = JSON.parse(
			new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes),
		);
	} catch {
		throw new Error(INVALID_JSON);
	}
	return chatExportEntry(data);
}

export async function inspectChatExport({
	file,
	range,
}: ChatExportRequest): Promise<ChatExportResult> {
	if (range) {
		const entry = await readEntry(file, range);
		if (!entry) throw new Error(UNSUPPORTED_JSON);
		return { transcripts: entry.read(), oneChat: entry.oneChat };
	}

	// An export .zip is unpacked here; its conversations files are read as one.
	const zipped = await isZip(file);
	const parts = zipped ? await zipConversations(file) : [file];
	const whole = parts.length > 1 ? new Blob(parts) : parts[0]!;
	const rows: ChatExportRow[] = [];
	let base = 0;
	for (const part of parts) {
		for await (const { range, buffered } of conversationRanges(part)) {
			const entry = await readEntry(part, range, buffered);
			if (entry)
				rows.push({
					start: base + range.start,
					end: base + range.end,
					title: entry.title,
					updatedAt: entry.updatedAt,
				});
		}
		base += part.size;
	}
	if (!rows.length) throw new Error(UNSUPPORTED_JSON);
	if (rows.length === 1)
		return inspectChatExport({ file: whole, range: rows[0]! });
	// Newest first; conversations without a date keep their file order below.
	rows.sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""));
	return zipped ? { rows, file: whole } : { rows };
}
