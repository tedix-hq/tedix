import type { BodyExecutionUsage } from "@tedix/api-contract/schemas/body-certification";
import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { TediRuntimeEventKind } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import { classifyRunTerminalReason } from "@tedix/api-contract/schemas/cognitive-runtime-terminal";
import { buildTediTurnRuntimeEvent } from "@tedix/api-contract/utils/runtime-events";
import type { DurableCodePause } from "./durable-codemode-lifecycle";

const RUNTIME_BACKEND = "cloudflare-agents" as const;

export interface TurnBlob {
	content: string;
	attachments?: LedgerAttachment[];
	ts: number;
}

interface LedgerAttachment {
	content: string;
	fileName: string;
	mimeType: string;
	type: "audio" | "file" | "image";
}

/**
 * Build a single canonical event blob.
 *
 * The API contract (`RecordRuntimeEventInputSchema`) accepts optional `id`
 * and `createdAt`, but the `HttpPlatformClient.recordRuntimeEvent(...)` type
 * is `TediRuntimeEvent` (strict). We populate both so the call type-checks
 * and the server still gets deterministic, replay-safe IDs.
 */
export function buildEvent(opts: {
	tediId: string;
	conversationId: string;
	runId: string;
	kind: TediRuntimeEventKind;
	sequence: number;
	createdAt: string;
	idSuffix: number | "conv-created";
	payload?: Record<string, unknown>;
	traceId?: string;
}): TediRuntimeEvent {
	return buildTediTurnRuntimeEvent({
		tediId: opts.tediId,
		kind: opts.kind,
		conversationId: opts.conversationId,
		runId: opts.runId,
		sequence: opts.sequence,
		idSuffix: opts.idSuffix,
		payload: opts.payload,
		runtimeBackend: RUNTIME_BACKEND,
		traceId: opts.traceId,
		createdAt: opts.createdAt,
	});
}

export function buildConversationCreatedEvent(opts: {
	tediId: string;
	conversationId: string;
	runId: string;
	traceId?: string;
	createdAt: string;
}): TediRuntimeEvent {
	return buildTediTurnRuntimeEvent({
		tediId: opts.tediId,
		kind: "conversation.created",
		conversationId: opts.conversationId,
		eventIdRunId: opts.runId,
		idSuffix: "conv-created",
		runtimeBackend: RUNTIME_BACKEND,
		traceId: opts.traceId,
		createdAt: opts.createdAt,
	});
}

export function messagePayload(turn: TurnBlob, role: "user" | "assistant") {
	return {
		role,
		content: turn.content,
		...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
	};
}

export function approvalRequestedPayload(pause: DurableCodePause) {
	return {
		surface: "durable_codemode",
		executionId: pause.executionId,
		pending: pause.pending,
	};
}

export function runCompletedPayload(
	tokensUsed: number | null | undefined,
	usage: BodyExecutionUsage | null | undefined,
	stopReason: string | undefined,
): Record<string, unknown> | undefined {
	const payload = {
		...(tokensUsed != null ? { tokensUsed } : {}),
		...(usage ? { usage } : {}),
		...(["step_ceiling", "provider_error"].includes(stopReason ?? "")
			? { stopReason }
			: {}),
	};
	return Object.keys(payload).length > 0 ? payload : undefined;
}

export function failedAssistantMessagePayload(turn: TurnBlob, error: string) {
	return {
		role: "assistant",
		content: turn.content,
		error: error.slice(0, 2000),
		status: "failed",
	};
}

export function runFailedPayload(
	error: string,
	hasAssistantContent: boolean,
	recovery: object | undefined,
) {
	// Absent prose alone does not distinguish an empty model response from
	// a runtime or tool failure. Only include a reason when classified.
	const reason = classifyRunTerminalReason({
		error,
		hasAssistantContent,
		recovery: Boolean(recovery),
	});
	return {
		error: error.slice(0, 2000),
		...(reason === undefined ? {} : { reason }),
		...(recovery ? { recovery } : {}),
	};
}
