import { isScheduledLedgerPrompt } from "@tedix/context-core/request-ledger";
import { humanText, scrub, typedRemainder } from "../learn-sessions";
import { redact } from "./decision-capture-redact";
import { type JsonObject, isObject } from "./hook-json";

const TEXT_LIMIT = 8000;
/** Most of a prompt kept when only code, tags or a log were found in it. */
const FILTERED_LIMIT = 2000;
export const FILTERED_MARK =
	"[filtered: this message was only code, tags or a pasted log; shortened, it may still hold a request]";
const ACTIVITY_LIMIT = 4000;
const LINE_LIMIT = 240;
/**
 * Characters of one event's text. The upload schema sets no maximum; the
 * server stores the text in one D1 row of at most 2,000,000 bytes, and a
 * character takes up to three bytes.
 */
const UPLOAD_TEXT_LIMIT = 500_000;

export type LedgerMode = "prompt" | "turn";

function bounded(text: string, limit: number, keep: "head" | "tail"): string {
	const [value] = redact(scrub(text), limit, keep);
	return value;
}

export function redactedLine(text: string): string {
	return bounded(text.replace(/\s+/g, " ").trim(), LINE_LIMIT, "head");
}

/** The redacted text a hook would send, or undefined when it sends nothing. */
export function ledgerText(
	mode: LedgerMode,
	event: JsonObject,
): string | undefined {
	if (mode === "prompt") {
		if (
			typeof event.prompt !== "string" ||
			isScheduledLedgerPrompt(event.prompt)
		)
			return undefined;
		const text = humanText(event.prompt);
		if (text) return bounded(text, TEXT_LIMIT, "head") || undefined;
		const rest = typedRemainder(event.prompt);
		if (!rest) return undefined;
		// An ask sits above or below a paste, so both ends are kept.
		const full = bounded(rest, rest.length, "head");
		const half = FILTERED_LIMIT / 2;
		return `${FILTERED_MARK}\n${
			full.length > FILTERED_LIMIT
				? `${full.slice(0, half)}\n…\n${full.slice(-half)}`
				: full
		}`;
	}
	const message = event.last_assistant_message;
	if (
		typeof message !== "string" ||
		!message.trim() ||
		/^\s*<heartbeat/.test(message)
	)
		return undefined;
	return bounded(message, message.length, "tail") || undefined;
}

function blockText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.map((block) =>
			isObject(block) && typeof block.text === "string" ? block.text : "",
		)
		.join("\n");
}

/** Keep asks below a summary's opening paragraph visible to the reflector. */
export function assistantActivity(text: string): string[] {
	if (/^\s*<heartbeat/.test(text)) return [];
	return text
		.split("\n")
		.filter((part) => part.trim())
		.map((part) => `Agent said: ${redactedLine(part)}`);
}

/** Activity lines of one Claude Code transcript entry. */
function claudeActivity(
	entry: JsonObject,
	tools: Map<string, string>,
	failed: Set<string>,
): string[] {
	const content = entry.message?.content;
	if (!Array.isArray(content)) return [];
	const lines: string[] = [];
	for (const block of content) {
		if (!isObject(block)) continue;
		if (
			entry.type === "assistant" &&
			block.type === "text" &&
			typeof block.text === "string" &&
			!/^\s*<heartbeat/.test(block.text)
		)
			lines.push(...assistantActivity(block.text));
		if (block.type === "tool_use" && typeof block.id === "string") {
			const name = String(block.name ?? "tool");
			tools.set(block.id, name);
			const input = isObject(block.input) ? block.input : {};
			if (name === "Agent" || name === "Task")
				lines.push(
					`Started ${input.run_in_background ? "background " : ""}agent: ${redactedLine(String(input.description ?? input.prompt ?? ""))}`,
				);
		}
		if (block.type === "tool_result") {
			const name = tools.get(String(block.tool_use_id)) ?? "tool";
			const text = blockText(block.content);
			if (block.is_error === true) {
				failed.add(name);
				lines.push(
					`Failed ${name}: ${redactedLine(text.split("\n")[0] ?? "")}`,
				);
			} else if (failed.delete(name)) {
				lines.push(`Succeeded ${name} after failure: ${redactedLine(text)}`);
			} else if (name === "Agent" || name === "Task")
				lines.push(`Agent reported: ${redactedLine(text)}`);
		}
	}
	return lines;
}

/** Activity lines of one Codex rollout entry. */
function codexActivity(
	entry: JsonObject,
	failed: Set<string>,
	tools: Map<string, string>,
): string[] {
	const payload = isObject(entry.payload) ? entry.payload : {};
	if (
		(payload.type === "function_call" || payload.type === "custom_tool_call") &&
		typeof payload.call_id === "string"
	) {
		let detail = "";
		try {
			const args = JSON.parse(String(payload.arguments ?? "{}"));
			detail =
				typeof args.cmd === "string"
					? ` (${redactedLine(args.cmd).slice(0, 120)})`
					: "";
		} catch {
			/* Some tools take raw source rather than JSON. */
		}
		tools.set(payload.call_id, `${String(payload.name ?? "command")}${detail}`);
		return [];
	}
	if (
		entry.type === "response_item" &&
		payload.type === "message" &&
		payload.role === "assistant" &&
		(payload.channel === undefined ||
			payload.channel === "commentary" ||
			payload.channel === "final")
	) {
		const content = Array.isArray(payload.content) ? payload.content : [];
		return content.flatMap((block: unknown) =>
			isObject(block) &&
			typeof block.text === "string" &&
			!/^\s*<heartbeat/.test(block.text)
				? assistantActivity(block.text)
				: [],
		);
	}
	if (
		payload.type !== "function_call_output" &&
		payload.type !== "custom_tool_call_output"
	)
		return [];
	const rawOutput = Array.isArray(payload.output)
		? blockText(payload.output)
		: String(payload.output ?? "");
	const output = rawOutput
		.split("\n")
		.map((text) => {
			try {
				const receipt = JSON.parse(text);
				if (
					typeof receipt.output === "string" &&
					typeof receipt.exit_code === "number"
				)
					return `Exit code: ${receipt.exit_code}\n${receipt.output}`;
			} catch {
				/* Plain text is already the tool result. */
			}
			return text;
		})
		.join("\n");
	const name = tools.get(String(payload.call_id)) ?? "command";
	const codes = [
		...output.matchAll(
			/"exit_code"\s*:\s*(-?\d+)|(?:Exit code:|Process exited with code)\s*(-?\d+)/g,
		),
	].map((match) => Number(match[1] ?? match[2]));
	const exit = codes.find((code) => code !== 0) ?? 0;
	const toolError =
		/"isError"\s*:\s*true|MCP tool error:|Error executing tool|^\s*\{"error"\s*:/i.test(
			output,
		);
	if (exit !== 0 || toolError) {
		failed.add("command");
		const detail =
			output
				.split("\n")
				.find((text) =>
					/\b(error|denied|forbidden|bad_request|failed|exception|traceback)\b/i.test(
						text,
					),
				) ?? output;
		return [
			`Failed ${name}${exit ? ` (exit ${exit})` : ""}: ${redactedLine(detail)}`,
		];
	}
	return codes.length && failed.delete("command")
		? [`Succeeded ${name} after failure: ${redactedLine(output)}`]
		: [];
}

function isHumanTurn(entry: JsonObject): boolean {
	if (entry.type === "user" && !entry.isMeta) {
		const content = entry.message?.content;
		if (
			Array.isArray(content) &&
			content.some((block) => isObject(block) && block.type === "tool_result")
		)
			return false;
		return humanText(blockText(content)) !== null;
	}
	const payload = isObject(entry.payload) ? entry.payload : {};
	return (
		entry.type === "event_msg" &&
		payload.type === "user_message" &&
		typeof payload.message === "string" &&
		humanText(payload.message) !== null
	);
}

/** Extract the last turn's redacted text and activity from JSONL. */
export function extractTurnActivity(text: string): {
	text: string;
	activity: string;
} {
	const entries: JsonObject[] = [];
	for (const raw of text.split("\n").reverse()) {
		try {
			const value: unknown = JSON.parse(raw);
			if (!isObject(value) || value.isSidechain) continue;
			if (isHumanTurn(value)) break;
			entries.push(value);
		} catch {
			// A torn write at the end of a transcript.
		}
	}
	entries.reverse();
	const tools = new Map<string, string>();
	const failed = new Set<string>();
	const lines: string[] = [];
	const messages: string[] = [];
	for (const entry of entries) {
		if (entry.isSidechain) continue;
		if (entry.type === "user" && entry.isMeta === true) {
			const report = blockText(entry.message?.content);
			if (report.includes("[Subagent hand-back]"))
				messages.push(`DELEGATED AGENT REPORT (not a user reply):\n${report}`);
		}
		const payload = isObject(entry.payload) ? entry.payload : {};
		const message =
			entry.type === "assistant"
				? blockText(entry.message?.content)
				: entry.type === "response_item" &&
					  payload.type === "message" &&
					  payload.role === "assistant" &&
					  (payload.channel === undefined ||
							payload.channel === "commentary" ||
							payload.channel === "final")
					? blockText(payload.content)
					: "";
		if (message.trim() && !/^\s*<heartbeat/.test(message))
			messages.push(message);
		if (entry.type === "user" || entry.type === "assistant") {
			const notice =
				/<task-notification>[\s\S]*?<summary>([\s\S]*?)<\/summary>/.exec(
					blockText(entry.message?.content),
				);
			if (notice)
				lines.push(`Background task: ${redactedLine(notice[1] ?? "")}`);
			lines.push(...claudeActivity(entry, tools, failed));
		} else lines.push(...codexActivity(entry, failed, tools));
	}
	const fullText = messages.join("\n\n");
	return {
		text: bounded(fullText, fullText.length, "head"),
		activity: bounded(
			lines.filter((item) => !item.startsWith("Agent said:")).join("\n"),
			ACTIVITY_LIMIT,
			"tail",
		),
	};
}

/** Redacted event text cut in the middle, keeping the turn's start and its closing asks. */
export function uploadText(text: string): string {
	const full = bounded(text, text.length, "head");
	if (full.length <= UPLOAD_TEXT_LIMIT) return full;
	const half = UPLOAD_TEXT_LIMIT / 2 - 2;
	return `${full.slice(0, half)}\n…\n${full.slice(-half)}`;
}
