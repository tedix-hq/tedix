import type {
	AssistantMessage,
	ImageContent,
	JsonObject,
	Message,
	TextContent,
	ToolResultMessage,
	Usage,
} from "@earendil-works/pi-ai";
import { type SessionMessage, type SessionMessagePart } from "agents/sessions";
import { type UserInput, type EntryRecord } from "@earendil-works/pi-durable";
import type { PiAgent } from "./pi-agent";

/** Passive transcript facade, backed by Pi entries rather than a second writer. */
export class PiApplicationSession {
	constructor(
		private readonly agent: Pick<
			PiAgent<Cloudflare.Env, unknown>,
			| "refreshMessages"
			| "messages"
			| "importLegacyHistory"
			| "waitUntilStable"
			| "piHarness"
			| "onPiMessagesCleared"
			| "nativePiSession"
		>,
	) {}
	async getMessage(id: string): Promise<SessionMessage | null> {
		await this.agent.refreshMessages();
		return this.agent.messages.find((message) => message.id === id) ?? null;
	}
	async clearMessages(): Promise<void> {
		await this.agent.importLegacyHistory();
		if (!(await this.agent.waitUntilStable({ timeout: 30_000 })))
			throw new Error("Cannot reset active Pi conversation");
		await (await this.agent.nativePiSession()).reset();
		await this.agent.onPiMessagesCleared();
		await this.agent.refreshMessages();
	}
}

function jsonObject(input: unknown): JsonObject {
	if (!input || typeof input !== "object" || Array.isArray(input))
		throw new Error("Legacy tool arguments are not an object");
	// Round-trip rejects cycles, bigint, and values that cannot enter Pi's durable state.
	const encoded = JSON.stringify(input);
	if (!encoded) throw new Error("Legacy tool arguments are not JSON");
	return JSON.parse(encoded) as JsonObject;
}
function text(input: unknown): string {
	if (typeof input === "string") return input;
	const encoded = JSON.stringify(input);
	if (encoded === undefined)
		throw new Error("Legacy tool result has no serializable value");
	return encoded;
}
function image(part: SessionMessagePart): ImageContent {
	if (!part.url || !part.mediaType?.startsWith("image/"))
		throw new Error("Unsupported legacy file media type");
	const separator = part.url.indexOf(",");
	if (
		!part.url.startsWith("data:") ||
		separator < 0 ||
		!part.url.slice(0, separator).endsWith(";base64")
	) {
		throw new Error("Legacy image requires materialized base64 data URL");
	}
	return {
		type: "image",
		mimeType: part.mediaType,
		data: part.url.slice(separator + 1),
	};
}
/** Context-only imported usage, never sent to accounting. Original metadata stays in legacy storage. */
const importedUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
function timestamp(message: SessionMessage): number {
	return message.createdAt?.getTime() ?? 0;
}
export function sessionUserInput(message: string | SessionMessage): UserInput {
	if (typeof message === "string") return message;
	if (message.role !== "user")
		throw new Error("Pi input projection requires a user message");
	const result: (TextContent | ImageContent)[] = [];
	for (const part of message.parts) {
		if (part.type === "text" && typeof part.text === "string")
			result.push({ type: "text", text: part.text });
		else if (part.type === "file") result.push(image(part));
		else if (part.type !== "step-start")
			throw new Error(`Unsupported user part: ${part.type}`);
	}
	if (!result.length) throw new Error("User message has no model input");
	return result;
}

/** Passive import. Tool results are contributed after their owning assistant call. */
export function legacySessionMessages(
	message: SessionMessage,
): readonly Message[] {
	const at = timestamp(message);
	if (message.role === "user")
		return [
			{ role: "user", content: sessionUserInput(message), timestamp: at },
		];
	if (message.role === "system") {
		if (message.parts.some((part) => part.type !== "text"))
			throw new Error("Unsupported legacy system part");
		return [
			{
				role: "system",
				content: message.parts.map((part) => part.text ?? "").join("\n"),
				timestamp: at,
			},
		];
	}
	if (message.role !== "assistant")
		throw new Error(`Unsupported legacy role: ${message.role}`);
	const content: AssistantMessage["content"] = [];
	const outputs: ToolResultMessage[] = [];
	for (const part of message.parts) {
		if (part.type === "step-start") continue;
		if (part.type === "text" && typeof part.text === "string")
			content.push({ type: "text", text: part.text });
		else if (part.type === "reasoning")
			content.push({
				type: "thinking",
				thinking: part.text ?? part.reasoning ?? "",
			});
		else if (part.type.startsWith("tool-") || part.type === "dynamic-tool") {
			const name =
				part.toolName ??
				(part.type.startsWith("tool-") ? part.type.slice(5) : undefined);
			if (!name || !part.toolCallId)
				throw new Error("Legacy tool part has no stable call identity");
			if (part.state !== "output-available" && part.state !== "output-error") {
				throw new Error(
					`Unsettled legacy tool prevents Pi import: ${part.toolCallId}`,
				);
			}
			content.push({
				type: "toolCall",
				id: part.toolCallId,
				name,
				arguments: jsonObject(part.input),
			});
			outputs.push({
				role: "toolResult",
				toolCallId: part.toolCallId,
				toolName: name,
				content: [{ type: "text", text: text(part.output ?? part.result) }],
				isError: part.state === "output-error",
				timestamp: at,
			});
		} else throw new Error(`Unsupported legacy assistant part: ${part.type}`);
	}
	// An empty legacy turn (e.g. only step markers from a failed reply) carries
	// nothing for the model; failing here would lock the conversation forever.
	if (!content.length) return [];
	return [
		{
			role: "assistant",
			content,
			api: "tedix",
			provider: "tedix",
			model: "legacy-context",
			usage: importedUsage,
			stopReason: outputs.length ? "toolUse" : "stop",
			timestamp: at,
		},
		...outputs,
	];
}

export function entrySessionMessage(entry: EntryRecord): SessionMessage | null {
	const messages = entry.model;
	if (!messages?.length) return null;
	const original =
		entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
			? entry.data.originalId
			: undefined;
	const id = typeof original === "string" ? original : String(entry.id);
	const parts: SessionMessagePart[] = [];
	const first = messages[0];
	if (!first) return null;
	if (first.role === "system")
		return {
			id,
			role: "system",
			parts: [
				{
					type: "text",
					text:
						typeof first.content === "string"
							? first.content
							: first.content.map((part) => part.text).join(""),
				},
			],
			createdAt: new Date(first.timestamp),
		};
	if (first.role === "user") {
		const content =
			typeof first.content === "string"
				? [{ type: "text" as const, text: first.content }]
				: first.content;
		for (const part of content)
			parts.push(
				part.type === "text"
					? { type: "text", text: part.text }
					: {
							type: "file",
							mediaType: part.mimeType,
							url: `data:${part.mimeType};base64,${part.data}`,
						},
			);
		return { id, role: "user", parts, createdAt: new Date(first.timestamp) };
	}
	if (first.role === "toolResult") return null; // already attached to its assistant tool part below when available
	for (const part of first.content) {
		if (part.type === "text") parts.push({ type: "text", text: part.text });
		else if (part.type === "thinking")
			parts.push({ type: "reasoning", text: part.thinking });
		else {
			const result = messages.find(
				(message): message is ToolResultMessage =>
					message.role === "toolResult" && message.toolCallId === part.id,
			);
			parts.push({
				type: "dynamic-tool",
				toolName: part.name,
				toolCallId: part.id,
				input: part.arguments,
				state: result
					? result.isError
						? "output-error"
						: "output-available"
					: "input-available",
				...(result ? { output: result.content } : {}),
			});
		}
	}
	return { id, role: "assistant", parts, createdAt: new Date(first.timestamp) };
}
