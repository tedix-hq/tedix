import { asRecord, isRecord } from "@tedix/api-contract/utils/is-record";
import type { AgentEvent, AgentTurn } from "./agent-adapter";

export function acpInitializeParams() {
	return {
		protocolVersion: 1,
		clientCapabilities: {},
		clientInfo: { name: "tedix", version: "1" },
	};
}

export function acpPermissionOutcome(options: unknown, approve: boolean) {
	const allow =
		approve && Array.isArray(options)
			? options.find(
					(option) => isRecord(option) && option.kind === "allow_once",
				)
			: undefined;
	return isRecord(allow) && typeof allow.optionId === "string"
		? { outcome: { outcome: "selected", optionId: allow.optionId } }
		: { outcome: { outcome: "cancelled" } };
}

export function acpPromptParams(sessionId: string, turn: AgentTurn) {
	const marker = Buffer.from(turn.marker).toString("base64url");
	return {
		sessionId,
		prompt: [
			{ type: "text", text: `${turn.text}\n<!-- tedix-turn:${marker} -->` },
		],
	};
}

type AcpToolEvent = Extract<AgentEvent, { type: "tool" }>;
type AcpSessionUpdate =
	| { type: "config"; options: unknown[] }
	| { type: "history"; markers: string[] }
	| {
			type: "event";
			event: Extract<AgentEvent, { type: "message" | "tool" | "activity" }>;
	  };

export function decodeAcpSessionUpdate(
	value: unknown,
	turnId: string | undefined,
	tools: ReadonlyMap<string, AcpToolEvent>,
): AcpSessionUpdate | undefined {
	const update = asRecord(value);
	if (!update) return;
	const type = update.sessionUpdate;
	const content = asRecord(update.content);
	const text = content?.text;
	if (type === "config_option_update" && Array.isArray(update.configOptions))
		return { type: "config", options: update.configOptions };
	if (
		type === "user_message_chunk" &&
		content?.type === "text" &&
		typeof text === "string"
	) {
		const markers = Array.from(
			text.matchAll(/<!-- tedix-turn:([a-zA-Z0-9_-]+) -->/g),
			(match) => Buffer.from(match[1]!, "base64url").toString("utf8"),
		);
		return { type: "history", markers };
	}
	// Loaded history can include partial answers and tool calls from earlier turns.
	if (!turnId) return;
	if (
		type === "agent_message_chunk" &&
		content?.type === "text" &&
		typeof text === "string"
	)
		return {
			type: "event",
			event: { type: "message", turnId, role: "assistant", text },
		};
	if (type === "tool_call" || type === "tool_call_update") {
		const id = update.toolCallId;
		if (typeof id !== "string") return;
		const previous = tools.get(id);
		return {
			type: "event",
			event: {
				type: "tool",
				turnId,
				id,
				kind: typeof update.kind === "string" ? update.kind : previous?.kind,
				input: isRecord(update.rawInput) ? update.rawInput : previous?.input,
				name:
					typeof update.title === "string"
						? update.title
						: (previous?.name ?? "tool"),
				status:
					update.status === undefined
						? (previous?.status ?? "open")
						: update.status === "completed" || update.status === "failed"
							? "closed"
							: "open",
			},
		};
	}
	if (type === "agent_thought_chunk" && typeof text === "string")
		return { type: "event", event: { type: "activity", turnId } };
}

export function decodeAcpPromptUsage(
	result: Record<string, unknown> | undefined,
	turnId: string,
): Extract<AgentEvent, { type: "usage" }> | undefined {
	const usage = asRecord(result?.usage);
	if (
		typeof usage?.inputTokens !== "number" ||
		typeof usage.outputTokens !== "number"
	)
		return;
	return {
		type: "usage",
		turnId,
		inputTokens: usage.inputTokens,
		outputTokens: usage.outputTokens,
		...(typeof usage.cachedInputTokens === "number"
			? { cachedInputTokens: usage.cachedInputTokens }
			: {}),
	};
}
