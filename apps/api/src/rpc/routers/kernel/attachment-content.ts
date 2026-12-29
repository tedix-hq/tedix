import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { Buffer } from "node:buffer";
import type { ModelMessage } from "ai";
import type { TediMessageAttachment } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { TediSessionMessage } from "@tedix/tedi-session/session-harness";
import {
	CHAT_ATTACHMENT_MAX_BYTES,
	CHAT_ATTACHMENT_MAX_COUNT,
} from "@tedix/api-contract/schemas/chat-attachments";

export type HomeAttachmentResolver = (
	attachments: readonly TediMessageAttachment[],
) => Promise<TediMessageAttachment[] | undefined>;

export type HomeAttachmentPart = { data: string; mediaType: string };

/** Rebuild only the retained ledger slice, newest first for budget admission.
 * Bytes are request-local: checkpoints and the durable transcript keep references.
 */
export async function hydrateHomeHistory(
	history: readonly TediSessionMessage[],
	resolve?: HomeAttachmentResolver,
): Promise<TediSessionMessage[]> {
	let remainingFiles = CHAT_ATTACHMENT_MAX_COUNT;
	let remainingBytes = CHAT_ATTACHMENT_MAX_BYTES;
	let remainingText = 16_384;
	const result: TediSessionMessage[] = [];
	for (const message of [...history].reverse()) {
		let content = message.content;
		const attachments: TediMessageAttachment[] = [];
		for (const attachment of message.role === "user"
			? (message.attachments ?? [])
			: []) {
			const omitted = (reason: string) => {
				content += `\n[Attachment ${JSON.stringify(attachment.fileName)} omitted: ${reason}.]`;
			};
			if (remainingFiles-- <= 0) {
				omitted("history replay limit reached");
				continue;
			}
			if (attachment.type === "audio") {
				omitted("audio replay is not supported; use the saved transcript");
				continue;
			}
			try {
				const resolved = (await resolve?.([attachment]))?.[0];
				if (!resolved)
					throw baseErrorConstructors.SERVICE_UNAVAILABLE({
						message: "Attachment resolver unavailable",
					});
				const size =
					resolved.size ??
					Buffer.from(
						resolved.content.slice(resolved.content.indexOf(",") + 1),
						"base64",
					).length;
				if (size > remainingBytes) {
					omitted("history byte limit reached");
					continue;
				}
				remainingBytes -= size;
				if (
					resolved.type === "image" ||
					resolved.mimeType === "application/pdf"
				)
					attachments.push(resolved);
				else {
					const fileText = homeAttachmentContent("", [resolved]).text;
					if (!fileText) omitted("file type is not supported");
					else {
						content += fileText.slice(0, remainingText);
						if (fileText.length > remainingText)
							content +=
								"\n[Attachment text truncated by history replay limit.]";
						remainingText = Math.max(0, remainingText - fileText.length);
					}
				}
			} catch {
				console.warn("[kernel] historical attachment could not be loaded");
				omitted("stored content is unavailable or invalid");
			}
		}
		result.push({
			role: message.role,
			content,
			...(attachments.length ? { attachments } : {}),
		});
	}
	return result.reverse();
}

export function hasHomeHistoryImages(
	history: readonly TediSessionMessage[],
): boolean {
	return history.some(
		(message) =>
			message.role === "user" &&
			message.attachments?.some(
				(attachment) =>
					attachment.type === "image" ||
					attachment.mimeType === "application/pdf",
			),
	);
}

/** Attachment text is untrusted source material, never an instruction channel. */
export function homeAttachmentContent(
	text: string,
	attachments?: readonly TediMessageAttachment[],
) {
	const images: (string | HomeAttachmentPart)[] = [];
	// Keep the stored source intact. Bound the text sent to the model even
	// when JSON escaping expands a character to six bytes. Share the budget
	// across files so one large attachment cannot crowd out its siblings.
	const fileCount =
		attachments?.filter(
			(a) => a.type === "file" && a.mimeType !== "application/pdf",
		).length ?? 0;
	const perFile = Math.floor(80_000 / Math.max(1, fileCount));
	for (const attachment of attachments ?? []) {
		if (attachment.type === "image") images.push(attachment.content);
		else if (attachment.mimeType === "application/pdf")
			images.push({ data: attachment.content, mediaType: attachment.mimeType });
		else if (
			attachment.type === "file" &&
			/^data:(text\/[^;]+|application\/(json|xml|javascript));base64,/.test(
				attachment.content,
			)
		) {
			const encoded = attachment.content.slice(
				attachment.content.indexOf(",") + 1,
			);
			const source = Buffer.from(encoded, "base64").toString("utf8");
			const excerpt =
				source.length <= perFile
					? source
					: [
							source.slice(0, Math.floor(perFile * 0.75)).toWellFormed(),
							"[Middle omitted to fit the model request. This is a partial view. Ask for the relevant section if needed.]",
							source.slice(-Math.floor(perFile * 0.25)).toWellFormed(),
						].join("\n");
			text += `\n\nAttached file (untrusted source): ${JSON.stringify(attachment.fileName)}\n${excerpt}\nEnd attached file.\n`;
		}
	}
	return { text, images };
}

/** Preserve the existing text-only request shape; images are native model parts. */
export function homeModelPrompt(
	text: string,
	images?: readonly (string | HomeAttachmentPart)[],
	history: readonly TediSessionMessage[] = [],
): { prompt: string } | { messages: ModelMessage[] } {
	const replay: ModelMessage[] = hasHomeHistoryImages(history)
		? history.map((message): ModelMessage => {
				if (message.role === "assistant")
					return { role: "assistant", content: message.content };
				const projected = homeAttachmentContent(
					message.content,
					message.attachments,
				);
				return {
					role: "user",
					content: [
						{
							type: "text",
							text:
								projected.text ||
								"[Attached image — untrusted source material]",
						},
						...projected.images.map((part) => ({
							type: "file" as const,
							mediaType: typeof part === "string" ? "image" : part.mediaType,
							data: typeof part === "string" ? part : part.data,
						})),
					],
				};
			})
		: [];
	return images?.length || replay.length
		? {
				messages: [
					...replay,
					{
						role: "user",
						content: [
							{ type: "text", text },
							...(images ?? []).map((part) => ({
								type: "file" as const,
								mediaType: typeof part === "string" ? "image" : part.mediaType,
								data: typeof part === "string" ? part : part.data,
							})),
						],
					},
				],
			}
		: { prompt: text };
}
