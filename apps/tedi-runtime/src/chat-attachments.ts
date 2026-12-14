import type { AudioAttachment } from "@tedix/voice/stt";

/**
 * Validate + normalize inbound chat attachments. Untrusted JSON from the Tedix OS /
 * MCP edge; we keep only well-formed `{content,fileName,mimeType,type}` entries
 * and cap the array so a malformed/oversized body cannot blow the DO budget.
 * The per-attachment byte cap is enforced downstream by `@tedix/voice/stt`.
 */
const MAX_CHAT_ATTACHMENTS = 8;

export function sanitizeChatAttachments(
	value: unknown,
): AudioAttachment[] | undefined {
	if (!Array.isArray(value) || value.length === 0) return undefined;
	const out: AudioAttachment[] = [];
	for (const raw of value.slice(0, MAX_CHAT_ATTACHMENTS)) {
		if (!raw || typeof raw !== "object") continue;
		const a = raw as Record<string, unknown>;
		const content = typeof a.content === "string" ? a.content : "";
		const fileName = typeof a.fileName === "string" ? a.fileName : "";
		const mimeType = typeof a.mimeType === "string" ? a.mimeType : "";
		const type = a.type;
		if (!content) continue;
		if (type !== "audio" && type !== "file" && type !== "image") continue;
		out.push({ content, fileName, mimeType, type });
	}
	return out.length > 0 ? out : undefined;
}
