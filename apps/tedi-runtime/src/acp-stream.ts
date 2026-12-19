import { asRecord } from "@tedix/api-contract/utils/is-record";
import { errorMessage } from "@tedix/worker-kit/error-message";
import { CHAT_MESSAGE_TYPES } from "agents/chat";
import type {
	AcpConnection,
	NativeAcpHost,
	NativeAcpTurnInput,
} from "./acp-connection";

export function reportAcpStreamError(
	host: Pick<NativeAcpHost, "onError">,
	connection: AcpConnection,
	requestId: string,
	error: unknown,
): void {
	host.onError(error);
	connection.send(
		JSON.stringify({
			type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
			id: requestId,
			body: errorMessage(error),
			done: true,
			error: true,
		}),
	);
}

function forwardNativeAcpChunk(
	connection: AcpConnection,
	requestId: string,
	body: string,
	replay = false,
): void {
	const frame = asRecord(JSON.parse(body));
	if (frame?.type === "data-pi-snapshot") {
		const data = asRecord(frame.data);
		if (!data || !Array.isArray(data.messages))
			throw new Error("Native ACP snapshot lacks messages");
		const messages = [...data.messages];
		const partial = asRecord(data.partialMessage);
		if (
			partial &&
			typeof partial.id === "string" &&
			partial.role === "assistant" &&
			Array.isArray(partial.parts)
		)
			messages.push(partial);
		connection.send(
			JSON.stringify({ type: CHAT_MESSAGE_TYPES.CHAT_MESSAGES, messages }),
		);
		return;
	}
	connection.send(
		JSON.stringify({
			type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
			id: requestId,
			body,
			done: false,
			...(replay ? { replay: true } : {}),
		}),
	);
}

export async function pumpNativeAcpResume(
	connection: AcpConnection,
	requestId: string,
	stream: ReadableStream<Uint8Array>,
): Promise<void> {
	const reader = stream.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let completed = false;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			buffer += decoder.decode(next.value, { stream: true });
			for (;;) {
				const end = buffer.indexOf("\n");
				if (end < 0) break;
				const line = buffer.slice(0, end);
				buffer = buffer.slice(end + 1);
				if (!line) continue;
				const value = asRecord(JSON.parse(line));
				if (!value) continue;
				if (value.kind === "chunk" && typeof value.body === "string")
					forwardNativeAcpChunk(connection, requestId, value.body, true);
				if (value.kind === "error")
					throw new Error(
						typeof value.message === "string"
							? value.message
							: "ACP resume failed",
					);
				if (value.kind === "done") {
					completed = true;
					connection.send(
						JSON.stringify({
							type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
							id: requestId,
							body: "",
							done: true,
							replay: true,
						}),
					);
				}
			}
		}
		if (!completed) throw new Error("ACP resume ended without terminal frame");
	} finally {
		reader.releaseLock();
	}
}

export async function pumpNativeAcpTurn(
	host: Pick<NativeAcpHost, "streamChatTurn" | "onError">,
	connection: AcpConnection,
	requestId: string,
	input: NativeAcpTurnInput,
): Promise<void> {
	const response = await host.streamChatTurn(input);
	const reader = response.body?.getReader();
	if (!reader) throw new Error("ACP turn stream unavailable");
	const decoder = new TextDecoder();
	let buffer = "";
	let completed = false;
	try {
		for (;;) {
			const next = await reader.read();
			if (next.done) break;
			buffer += decoder.decode(next.value, { stream: true });
			for (;;) {
				const end = buffer.indexOf("\n\n");
				if (end < 0) break;
				const frame = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const data = frame
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.slice(5).trimStart())
					.join("\n");
				if (!data) continue;
				const value = asRecord(JSON.parse(data));
				if (!value) continue;
				if (value.kind === "chunk" && typeof value.body === "string")
					forwardNativeAcpChunk(connection, requestId, value.body);
				if (value.kind === "error")
					throw new Error(
						typeof value.message === "string"
							? value.message
							: "ACP turn failed",
					);
				if (value.kind === "done") {
					completed = true;
					connection.send(
						JSON.stringify({
							type: CHAT_MESSAGE_TYPES.USE_CHAT_RESPONSE,
							id: requestId,
							body: "",
							done: true,
						}),
					);
				}
			}
		}
		if (!completed) throw new Error("ACP turn ended without terminal frame");
	} catch (error) {
		reportAcpStreamError(host, connection, requestId, error);
	} finally {
		reader.releaseLock();
	}
}
