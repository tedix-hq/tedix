import type { Author } from "chat";

export function formatTelegramAuthorLabel(author: Author): string {
	return (
		author.userName ? `@${author.userName}` : author.fullName || author.userId
	)
		.replace(/[\r\n:]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
}

export function splitTelegramReply(text: string): string[] {
	const chunks: string[] = [];
	let remaining = text;
	while (remaining.length > 3500) {
		let boundary = remaining.lastIndexOf("\n", 3500);
		if (boundary < 1750) boundary = remaining.lastIndexOf(" ", 3500);
		if (boundary < 1750) {
			boundary = 3500;
			const lastUnit = remaining.charCodeAt(boundary - 1);
			if (lastUnit >= 0xd800 && lastUnit <= 0xdbff) boundary--;
		}
		chunks.push(remaining.slice(0, boundary));
		remaining = remaining.slice(boundary);
	}
	if (remaining.trim()) chunks.push(remaining);
	return chunks;
}

/** Consume the existing streamChatTurn SSE contract without selecting latest history. */
export async function consumeTelegramTurnStream(
	response: Response,
	onDelta?: (text: string) => void,
): Promise<string> {
	if (!response.ok || !response.body)
		throw new Error(`Telegram turn stream unavailable (${response.status})`);
	const reader = response.body.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	let answer: string | undefined;
	const frame = (block: string) => {
		const data = block
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice(5).trimStart())
			.join("\n");
		if (!data) return;
		let event: {
			kind?: string;
			text?: string;
			message?: string;
		};
		try {
			event = JSON.parse(data);
		} catch {
			throw new Error("Telegram turn stream frame malformed");
		}
		if (event.kind === "error")
			throw new Error(event.message ?? "Telegram turn failed");
		if (event.kind === "delta" && typeof event.text === "string")
			onDelta?.(event.text);
		if (event.kind === "done" && typeof event.text === "string")
			answer = event.text;
	};
	try {
		for (;;) {
			const next = await reader.read();
			pending += decoder
				.decode(next.value, { stream: !next.done })
				.replace(/\r\n/g, "\n");
			let boundary: number;
			while ((boundary = pending.indexOf("\n\n")) >= 0) {
				frame(pending.slice(0, boundary));
				pending = pending.slice(boundary + 2);
			}
			if (next.done) break;
		}
		if (pending.trim()) frame(pending);
		if (answer === undefined)
			throw new Error("Telegram turn ended without owned terminal answer");
		return answer;
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	} finally {
		reader.releaseLock();
	}
}
