import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import {
	blocksFromRichText,
	markdownDocument,
} from "@tedix/api-contract/utils/os-document";
import {
	OS_DOCUMENT_MAX_BLOCKS,
	OS_OUTPUT_CONTENT_MAX_BYTES,
} from "@tedix/api-contract/utils/os-output-limits";
import { decodeTextFile } from "@tedix/api-contract/utils/workspace-file-text";

const TOO_LARGE =
	"This file is too large to copy into one document. Split it into smaller files and upload them.";

export async function readTextFileCopy(
	url: string,
	format: "markdown" | "plain",
	maxBytes: number,
) {
	const response = await fetch(url);
	if (!response.ok || response.status === 206 || !response.body) {
		await response.body?.cancel();
		throw new Error("The whole file could not be downloaded.");
	}
	const reader = response.body.getReader();
	const bytes = new Uint8Array(maxBytes);
	let length = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (length + value.byteLength > maxBytes) {
				await reader.cancel();
				throw new Error(TOO_LARGE);
			}
			bytes.set(value, length);
			length += value.byteLength;
		}
	} finally {
		reader.releaseLock();
	}
	const text = decodeTextFile(bytes.subarray(0, length));
	if (text === null) throw new Error("This file is not readable UTF-8 text.");

	let richText: OsRichTextDocument;
	try {
		richText =
			format === "markdown"
				? markdownDocument(text, { forFileCopy: true })
				: {
						type: "doc",
						content: text.split(/\r\n|\r|\n/).map((line) => ({
							type: "paragraph",
							...(line ? { content: [{ type: "text", text: line }] } : {}),
						})),
					};
		const body = {
			kind: "document" as const,
			richText,
			blocks: blocksFromRichText(richText),
		};
		if (
			richText.content.length > OS_DOCUMENT_MAX_BLOCKS ||
			new TextEncoder().encode(JSON.stringify(body)).byteLength >
				OS_OUTPUT_CONTENT_MAX_BYTES ||
			!OsOutputContentSchema.safeParse(body).success
		)
			throw new Error(TOO_LARGE);
	} catch (error) {
		// A file can also exceed the parser's nesting limit with very few bytes.
		if (error instanceof RangeError) throw new Error(TOO_LARGE);
		throw error;
	}
	return { kind: "document", richText, parseMarkdown: false } as const;
}
