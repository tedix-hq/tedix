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

export const TEXT_COPY_MAX_BYTES = 1024 * 1024;

export const MARKDOWN_COPY_CHANGES = [
	"Picture references stay as text. Tedix doesn’t load pictures from other sites.",
];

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
	return textFileCopy(bytes.subarray(0, length), format);
}

export function textFileCopy(bytes: Uint8Array, format: "markdown" | "plain") {
	const text = decodeTextFile(bytes);
	if (text === null) throw new Error("This file is not readable UTF-8 text.");

	try {
		const richText: OsRichTextDocument =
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
		return { ...body, parseMarkdown: false } as const;
	} catch (error) {
		// A file can also exceed the parser's nesting limit with very few bytes.
		if (error instanceof RangeError) throw new Error(TOO_LARGE);
		throw error;
	}
}
