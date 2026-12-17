import { basename } from "node:path";
import { redact } from "./hooks/decision-capture-redact";
import {
	humanText,
	parseClaudeSession,
	parseCodexSession,
	scrub,
	type SessionFile,
	textParts,
} from "./learn-sessions";

type Json = Record<string, any>;
type Harness = SessionFile["harness"];

export interface ToolEvent {
	/** Short, redacted name of what ran: a command head or a tool name. */
	head: string;
	failed: boolean;
	denied: boolean;
	/** Normalized, redacted first error line; empty when it succeeded. */
	error: string;
	at: string;
	/** Call-to-result time, when both timestamps are known. */
	ms: number | null;
}

export interface SessionSignals {
	harness: Harness;
	sessionId: string;
	cwd: string | null;
	origin: string | null;
	/** The host's short session title, when it kept one. */
	title: string | null;
	/** Everything the person typed, of any length. */
	asks: Array<{ text: string; at: string }>;
	tools: ToolEvent[];
}

export const short = (text: string, limit: number) =>
	redact(scrub(text).replace(/\s+/g, " "), limit)[0];

const DENIED =
	/permission|denied|doesn'?t want to proceed|tool use was rejected|\bRejected\(|Blocked:|requires? approval|Refusing to/i;
/** Tools whose duration is someone waiting on purpose, not a stall. */
const WAITS =
	/^(?:sleep|wait|wait_agent|wait_threads|write_stdin|Monitor|TaskOutput|ScheduleWakeup|AskUserQuestion|request_user_input\w*|spawn_agent|Agent|Task|mcp__\w*wait\w*)$/i;
/** Shell commands that poll on purpose: a loop that sleeps, or a watch. */
const POLLS =
	/\b(?:until|while|for)\b[\s\S]*\bsleep\b|\bgh run watch\b|\s--watch\b/;
/** Flags whose next word is their value, not a subcommand. */
const VALUE_FLAGS = new Set([
	"-w",
	"-C",
	"-R",
	"-c",
	"-o",
	"--cwd",
	"--organization",
	"--workspace",
	"--filter",
	"--repo",
	"--prefix",
]);

/** The first three meaningful words of a shell command, e.g. "git push origin". */
export function commandHead(command: string): string {
	const segments = command
		.split(/&&|\|\||;|\n|\|/)
		.map((segment) => segment.trim())
		.filter(Boolean);
	const segment =
		segments.find(
			(s) =>
				!/^(?:cd|export|set|source|sleep|echo|printf|true|:)\b/.test(s) &&
				// Not only assignments. Word by word: a single regex over the
				// whole segment backtracks exponentially on "0=0=0=...".
				!s.split(/\s+/).every((word) => /^\w+=/.test(word)),
		) ??
		segments[0] ??
		"";
	const out: string[] = [];
	const words = segment.split(/\s+/);
	for (let i = 0; i < words.length && out.length < 3; i++) {
		const word = words[i]!;
		if (!out.length && /^\w+=/.test(word)) continue;
		if (word.startsWith("-")) {
			if (VALUE_FLAGS.has(word)) i++;
			continue;
		}
		if (/^["'$`(<>{\\]/.test(word)) break;
		if (word.includes("://")) {
			out.push(word.replace(/^\w+:\/\/([^/\s]+).*$/, "$1"));
			continue;
		}
		out.push(word.includes("/") ? basename(word) || word : word);
	}
	return short(out.join(" "), 60) || "shell";
}

const BOILERPLATE =
	/^(?:Exit code:? -?\d+|Script (?:failed|completed)|Wall time|Output:|Script error:|Chunk ID|Original token count|Process exited|Command:|Warning: truncated output|Total output lines)/i;
const ERRORISH =
	/error|fail|denied|not found|no such|refus|cannot|can't|unable|invalid|fatal|reject|blocked|timed? ?out|permission/i;

/** One stable, redacted line that names what went wrong. */
export function errorLine(output: string): string {
	const lines = output
		.replace(/<\/?tool_use_error>/g, "")
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line && !BOILERPLATE.test(line));
	const line = lines.find((l) => ERRORISH.test(l)) ?? lines[0] ?? "";
	// Bound redaction work while leaving room beyond the displayed summary.
	return short(
		scrub(line.slice(0, 1000))
			.replace(/https?:\/\/([^/\s]+)\S*/g, "$1")
			.replace(/(?:~|\.{1,2}|[\w.@-]+)?(?:\/[^\s'"`:,)/]+)+\/?/g, "<path>")
			.replace(/\b[0-9a-f]{7,}\b/gi, "<id>")
			.replace(/\d+/g, "N"),
		90,
	);
}

/** Exit 1 from a search or comparison means "no match", not an error. */
const NO_MATCH = /^(?:rg|grep|egrep|fgrep|test|diff|cmp|\[)\b/;

/** A pipeline exits with its last stage: `ls | grep x` finding nothing is no error. */
export function searchCommand(command: string): boolean {
	const last = command
		.split(/&&|\|\||;|\n|\|/)
		.map((stage) => stage.trim().replace(/^(?:\w+=\S*\s+)+/, ""))
		.filter(Boolean)
		.at(-1);
	return NO_MATCH.test(commandHead(command)) || NO_MATCH.test(last ?? "");
}

function toolEvent(
	name: string,
	head: string,
	failed: boolean,
	output: string,
	start: unknown,
	end: unknown,
	exit?: number,
	command = head,
): ToolEvent {
	const begun = typeof start === "string" ? Date.parse(start) : Number.NaN;
	const ended = typeof end === "string" ? Date.parse(end) : Number.NaN;
	const real = failed && !(exit === 1 && searchCommand(command));
	const error = real ? errorLine(output) : "";
	return {
		head,
		failed: real,
		// Only the error itself decides: command output may mention "permission".
		denied: real && DENIED.test(error),
		error,
		at: typeof end === "string" ? end : String(start ?? ""),
		ms:
			WAITS.test(name) ||
			POLLS.test(command) ||
			Number.isNaN(begun) ||
			Number.isNaN(ended)
				? null
				: Math.max(0, ended - begun),
	};
}

function toolName(name: unknown): string {
	return short(String(name ?? "tool"), 60);
}

/** Signals from one Claude Code transcript, or null when it is skipped. */
export function claudeSignals(rows: Json[]): SessionSignals | null {
	const base = parseClaudeSession(rows);
	if (base.skipped) return null;
	const signals: SessionSignals = {
		harness: "claude-code",
		sessionId: base.sessionId,
		cwd: base.cwd,
		origin: base.origin,
		title: base.title,
		asks: [],
		tools: [],
	};
	const uses = new Map<
		string,
		{ name: string; head: string; command?: string; at: unknown }
	>();
	for (const row of rows) {
		if (row.isSidechain) continue;
		const message = row.message;
		if (row.type === "assistant" && Array.isArray(message?.content)) {
			for (const part of message.content) {
				if (part?.type !== "tool_use" || typeof part.id !== "string") continue;
				const name = String(part.name ?? "tool");
				const command = part.input?.command;
				uses.set(part.id, {
					name,
					head:
						name === "Bash" && typeof command === "string"
							? commandHead(command)
							: toolName(name),
					command: typeof command === "string" ? command : undefined,
					at: row.timestamp,
				});
			}
			continue;
		}
		if (row.type !== "user" || !message || row.isMeta || row.isCompactSummary)
			continue;
		const content = message.content;
		if (
			Array.isArray(content) &&
			content.some((part) => part?.type === "tool_result")
		) {
			for (const part of content) {
				if (part?.type !== "tool_result") continue;
				const use = uses.get(part.tool_use_id);
				if (!use) continue;
				uses.delete(part.tool_use_id);
				const output = textParts(part.content, "text");
				const exit = /^Exit code (\d+)/.exec(output)?.[1];
				signals.tools.push(
					toolEvent(
						use.name,
						use.head,
						part.is_error === true,
						output,
						use.at,
						row.timestamp,
						exit === undefined ? undefined : Number(exit),
						use.command,
					),
				);
			}
			continue;
		}
		if (row.toolUseResult) continue;
		const kind = row.origin?.kind;
		if (kind !== undefined && kind !== "human") continue;
		const text = humanText(textParts(content, "text"));
		if (text && typeof row.timestamp === "string")
			signals.asks.push({ text, at: row.timestamp });
	}
	return signals;
}

/** Shell commands a Codex call ran: `exec_command` directly or inside an exec script. */
export function codexCommands(name: string, input: unknown): string[] {
	if (typeof input !== "string") return [];
	if (name === "exec_command" || name === "shell") {
		try {
			const args = JSON.parse(input);
			const cmd = args.cmd ?? args.command;
			if (typeof cmd === "string") return [cmd];
			if (Array.isArray(cmd)) return [cmd.map(String).join(" ")];
		} catch {
			return [];
		}
		return [];
	}
	const out: string[] = [];
	for (const match of input.matchAll(
		/exec_command\(\s*\{\s*["']?cmd["']?\s*:\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/g,
	))
		out.push(match[2]!.replace(/\\(.)/g, "$1"));
	return out;
}

export interface ExecResult {
	exit: number;
	output: string;
}

/** The `{exit_code, output}` results an exec script printed, in order. */
export function execResults(output: string): ExecResult[] {
	const out: ExecResult[] = [];
	const visit = (value: unknown, depth: number) => {
		if (!value || typeof value !== "object" || depth > 3) return;
		const record = value as Json;
		if (typeof record.exit_code === "number") {
			out.push({
				exit: record.exit_code,
				output: typeof record.output === "string" ? record.output : "",
			});
			return;
		}
		for (const child of Object.values(record)) visit(child, depth + 1);
	};
	for (const line of output.split("\n")) {
		const text = line.trim();
		if (!text.startsWith("{")) continue;
		try {
			visit(JSON.parse(text), 0);
		} catch {
			/* Not a result line. */
		}
	}
	return out;
}

/**
 * Tool events from one Codex call. An exec script can run several commands;
 * each printed result becomes an event, named by its command when the
 * results line up with the commands, else by the script.
 */
export function codexEvents(
	name: string,
	input: unknown,
	output: string,
	start: unknown,
	end: unknown,
): ToolEvent[] {
	const raw = codexCommands(name, input);
	const commands = raw.map(commandHead);
	const fallback =
		commands.length === 1
			? commands[0]!
			: name === "exec"
				? "exec script"
				: toolName(name);
	const event = (
		head: string,
		failed: boolean,
		text: string,
		exit?: number,
		timed = true,
		command = raw.length === 1 ? raw[0] : undefined,
	) =>
		toolEvent(
			timed ? name : "wait",
			head,
			failed,
			text,
			start,
			end,
			exit,
			command ?? head,
		);
	if (name === "exec" && output.startsWith("Script failed")) {
		const marker = output.indexOf("Script error:");
		const error = marker < 0 ? output : output.slice(marker + 13);
		const tool = /^\s*(\w+) (?:verification )?failed/m.exec(error)?.[1];
		return [event(tool ? toolName(tool) : fallback, true, error)];
	}
	const direct = /^(?:Exit code:?|Process exited with code) (-?\d+)/m.exec(
		output,
	);
	if (direct) {
		const exit = Number(direct[1]);
		return [event(fallback, exit !== 0, output, exit)];
	}
	const results = execResults(output);
	if (!results.length)
		return [event(fallback, /^collab \w+ failed/.test(output), output)];
	const aligned = results.length === commands.length;
	return results.map((result, i) =>
		event(
			aligned ? commands[i]! : fallback,
			result.exit !== 0,
			result.output,
			result.exit,
			i === 0,
			aligned ? raw[i] : undefined,
		),
	);
}

/** Signals from one Codex rollout, or null when it is skipped. */
export function codexSignals(rows: Json[]): SessionSignals | null {
	const base = parseCodexSession(rows);
	if (base.skipped) return null;
	const signals: SessionSignals = {
		harness: "codex",
		sessionId: base.sessionId,
		cwd: base.cwd,
		origin: base.origin,
		title: base.title,
		asks: [],
		tools: [],
	};
	const calls = new Map<
		string,
		{ name: string; input: unknown; at: unknown }
	>();
	for (const row of rows) {
		const payload = row.payload;
		if (row.type !== "response_item" || !payload) continue;
		if (payload.type === "message" && payload.role === "user") {
			const text = humanText(textParts(payload.content, "input_text"));
			if (text && typeof row.timestamp === "string")
				signals.asks.push({ text, at: row.timestamp });
			continue;
		}
		if (
			payload.type === "function_call" ||
			payload.type === "custom_tool_call"
		) {
			calls.set(String(payload.call_id), {
				name: String(payload.name ?? "tool"),
				input: payload.arguments ?? payload.input,
				at: row.timestamp,
			});
			continue;
		}
		if (
			payload.type === "function_call_output" ||
			payload.type === "custom_tool_call_output"
		) {
			const call = calls.get(String(payload.call_id));
			if (!call) continue;
			calls.delete(String(payload.call_id));
			const output =
				typeof payload.output === "string"
					? payload.output
					: textParts(payload.output, "input_text");
			signals.tools.push(
				...codexEvents(call.name, call.input, output, call.at, row.timestamp),
			);
		}
	}
	return signals;
}
