import { appSessions } from "@tedix/api-contract/utils/session-destinations";
import { isRecord } from "@tedix/api-contract/utils/is-record";

const CODING_CLI = /(?:^|[\s/;&|("'])(?:claude|codex|opencode(?:-cli)?)["']?\s/;
/** These flags leave no saved session to open. */
const NOT_SAVED = /\s--(?:ephemeral|no-session-persistence)(?:\s|$)/;
/** A longer line is skipped, so its reply stays in the plain output. */
const MAX_LINE_CHARS = 1_000_000;

type SessionEvent = { address?: string; id?: unknown; reply?: unknown };

/** One line of a CLI's own JSON output. Prose never names a session. */
function readEvent(line: string): SessionEvent | undefined {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	if (!isRecord(event) || typeof event.type !== "string") return;
	if (event.type === "thread.started")
		return {
			id: event.thread_id,
			address: appSessions.chatgpt.address(event.thread_id),
		};
	if (event.type === "item.completed")
		return isRecord(event.item) && event.item.type === "agent_message"
			? { reply: event.item.text }
			: undefined;
	if (event.sessionID)
		return {
			id: event.sessionID,
			address: appSessions.opencode.address(event.sessionID),
			reply:
				event.type === "text" && isRecord(event.part)
					? event.part.text
					: undefined,
		};
	return {
		id: event.session_id,
		address: appSessions.claude.address(event.session_id),
		reply: event.type === "result" ? event.result : undefined,
	};
}

/**
 * Reads the session a coding CLI reports while it runs, publishes the address
 * that opens it in the provider's own app, and keeps the final reply.
 */
export function watchCodingCliSession(
	command: string,
	publish: (text: string) => void,
) {
	if (!CODING_CLI.test(command) || NOT_SAVED.test(command)) return;
	let rest = "";
	let skipping = false;
	let session: { threadId: string; sessionUrl: string } | undefined;
	let reply = "";
	const read = (line: string) => {
		const event = readEvent(line);
		if (!event) return;
		if (!session && event.address && typeof event.id === "string") {
			session = { threadId: event.id, sessionUrl: event.address };
			publish(JSON.stringify({ sessionUrl: session.sessionUrl }));
		}
		if (typeof event.reply === "string" && event.reply.trim())
			reply = event.reply;
	};
	return {
		stdout(chunk: string) {
			const lines = (rest + chunk).split("\n");
			rest = lines.pop()!;
			for (const line of lines) {
				if (!skipping) read(line);
				skipping = false;
			}
			if (rest.length > MAX_LINE_CHARS) {
				rest = "";
				skipping = true;
			}
		},
		async finish(output: string, code: number | null) {
			if (!skipping) read(rest);
			if (!session) return output;
			return JSON.stringify({
				...session,
				status: code === 0 ? "completed" : "ended",
				// A failed run keeps its whole output, so the cause stays readable.
				reply: code === 0 && reply ? reply : output,
			});
		},
	};
}
