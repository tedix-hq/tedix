import type {
	ImageContent,
	TextContent,
	ToolResultMessage,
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
		if (!(await this.agent.waitUntilStable({ timeout: 30_000 })))
			throw new Error("Cannot reset active Pi conversation");
		await (await this.agent.nativePiSession()).reset();
		await this.agent.onPiMessagesCleared();
		await this.agent.refreshMessages();
	}
}

function image(part: SessionMessagePart): ImageContent {
	if (!part.url || !part.mediaType?.startsWith("image/"))
		throw new Error("Unsupported file media type");
	const separator = part.url.indexOf(",");
	if (
		!part.url.startsWith("data:") ||
		separator < 0 ||
		!part.url.slice(0, separator).endsWith(";base64")
	) {
		throw new Error("Image requires a materialized base64 data URL");
	}
	return {
		type: "image",
		mimeType: part.mediaType,
		data: part.url.slice(separator + 1),
	};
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
