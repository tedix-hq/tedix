import type { ChatImportTranscript } from "@tedix/api-contract/schemas/chat-import";
import {
	chatImportCandidate,
	readChatImportConversation,
} from "@tedix/api-contract/utils/chat-import";

type ExportRange = { start: number; end: number };
export type ChatExportRow = ExportRange & { title: string };
export type ChatExportRequest = { file: File; range?: ExportRange };
export type ChatExportResult =
	| { rows: ChatExportRow[] }
	| { transcript: ChatImportTranscript };
export type ChatExportResponse = ChatExportResult | { error: string };

const CHUNK_BYTES = 1024 * 1024;
const MAX_ENTRY_BYTES = 96 * 1024 * 1024;
const INVALID_JSON =
	"Unzip your ChatGPT or Claude export and choose its conversations JSON file.";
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

async function readCandidate(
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
	return chatImportCandidate(data);
}

export async function inspectChatExport({
	file,
	range,
}: ChatExportRequest): Promise<ChatExportResult> {
	if (range) {
		const candidate = await readCandidate(file, range);
		if (!candidate) throw new Error(UNSUPPORTED_JSON);
		return { transcript: readChatImportConversation(candidate) };
	}

	const rows: ChatExportRow[] = [];
	for await (const { range: entry, buffered } of conversationRanges(file)) {
		const candidate = await readCandidate(file, entry, buffered);
		if (candidate) rows.push({ ...entry, title: candidate.title });
	}
	if (!rows.length) throw new Error(UNSUPPORTED_JSON);
	if (rows.length === 1) return inspectChatExport({ file, range: rows[0]! });
	return { rows };
}
