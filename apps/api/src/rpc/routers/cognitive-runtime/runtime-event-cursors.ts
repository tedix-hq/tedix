import type { BaseContext } from "../../orpc";
import { getMappedDispatchRunId } from "@tedix/db/queries/cognitive-runtime";
import type { TediRuntimeEventRow } from "@tedix/db/queries/tedi-runtime-event-writes";
import type {
	TediConversation,
	TediMessage,
} from "@tedix/api-contract/schemas/cognitive-runtime";
import type { TediMessageRole } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import {
	decodeRuntimeEventCursor,
	encodeRuntimeEventCursor,
} from "@tedix/api-contract/schemas/cognitive-runtime-inputs";
import {
	nonNullRecord,
	normalizeAttachmentContent,
	numberFromPayload,
	stringFromPayload,
} from "./runtime-event-normalize";

export async function mappedDispatchRunIds(
	context: BaseContext,
	input: {
		tediId: string;
		runId?: string;
	},
): Promise<string[]> {
	if (!input.runId) return [];
	const mappedRunId = await getMappedDispatchRunId(context.db, {
		tediId: input.tediId,
		idempotencyKey: input.runId,
	});
	if (!mappedRunId || mappedRunId === input.runId) return [];
	return [mappedRunId];
}

// Previously issued cursors for these lists were bare timestamps.
export function decodeRuntimeListCursor(cursor: string | undefined) {
	return cursor ? (decodeRuntimeEventCursor(cursor) ?? cursor) : undefined;
}

export function nextRuntimeEventCursor(
	rows: Array<Pick<TediRuntimeEventRow, "createdAt" | "id">>,
	limit: number,
): string | null {
	const last = rows.length === limit ? rows[rows.length - 1] : undefined;
	return last
		? encodeRuntimeEventCursor({ createdAt: last.createdAt, id: last.id })
		: null;
}

export function readPayloadText(
	payload: Record<string, unknown> | undefined,
): string {
	return (
		stringFromPayload(payload?.content) ??
		stringFromPayload(payload?.text) ??
		stringFromPayload(nonNullRecord(payload?.message)?.content) ??
		""
	);
}

export function readPayloadAttachments(
	payload: Record<string, unknown> | undefined,
): TediMessage["attachments"] {
	if (!Array.isArray(payload?.attachments)) return undefined;
	const attachments: NonNullable<TediMessage["attachments"]> =
		payload.attachments.flatMap((attachment) => {
			const record = nonNullRecord(attachment);
			const content = stringFromPayload(record?.content);
			const durationMs = numberFromPayload(record?.durationMs);
			const fileName = stringFromPayload(record?.fileName);
			const mimeType = stringFromPayload(record?.mimeType);
			const size = numberFromPayload(record?.size);
			const type = stringFromPayload(record?.type);
			if (
				!content ||
				!fileName ||
				!mimeType ||
				(type !== "audio" && type !== "file" && type !== "image")
			) {
				return [];
			}
			return [
				{
					content: normalizeAttachmentContent({
						content,
						mimeType,
						type,
					}),
					...(durationMs && durationMs > 0
						? {
								durationMs,
							}
						: {}),
					fileName,
					mimeType,
					...(size !== undefined && size >= 0
						? {
								size,
							}
						: {}),
					type,
				},
			];
		});
	return attachments.length > 0 ? attachments : undefined;
}

export function readPayloadRole(
	payload: Record<string, unknown> | undefined,
	kind: string,
): TediMessageRole {
	const role = stringFromPayload(payload?.role);
	if (
		role === "system" ||
		role === "user" ||
		role === "assistant" ||
		role === "tool" ||
		role === "runtime"
	) {
		return role;
	}
	return kind === "message.received" ? "user" : "assistant";
}

export function inferConversationChannel(
	conversationId: string,
): string | null {
	if (conversationId.startsWith("agent:")) return "internal";
	const colonIdx = conversationId.indexOf(":");
	if (colonIdx > 0) return conversationId.slice(0, colonIdx);
	return null;
}

export function conversationMatchesInput(
	conversation: Pick<TediConversation, "id" | "title" | "channel">,
	input: {
		channel?: string;
		search?: string;
	},
): boolean {
	if (input.channel && conversation.channel !== input.channel) return false;
	if (input.search) {
		const q = input.search.toLowerCase();
		const title = conversation.title ?? "";
		return (
			conversation.id.toLowerCase().includes(q) ||
			title.toLowerCase().includes(q) ||
			(conversation.channel?.toLowerCase().includes(q) ?? false)
		);
	}
	return true;
}
