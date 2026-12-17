import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	AGENT_SESSION_DECISION_LIMITS,
	type AgentSessionDecision,
} from "@tedix/api-contract/schemas/agent-session-decisions";
import { redact } from "./hooks/decision-capture-redact";

// Only these hosts have local transcript parsers.
export type Harness = Extract<
	AgentSessionDecision["harness"],
	"claude-code" | "codex"
>;
export type Json = Record<string, any>;

export interface SessionFile {
	harness: Harness;
	path: string;
}

/** Replies shorter than this ("yes", "continue") teach nothing on their own. */
const MIN_REPLY_CHARS = 24;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const AGENT_CHARS = AGENT_SESSION_DECISION_LIMITS.agentMessageChars - 40;
const REPLY_CHARS = AGENT_SESSION_DECISION_LIMITS.replyChars - 40;

/** Text that reached the user turn but was not typed by the person. */
const INJECTED =
	/^\s*(?:<|\{|\[|>>>|# AGENTS\.md|#+ Files (?:mentioned|pasted) by the user|Base directory for this skill|This session is being continued|Caveat:|Another (?:Claude|Codex) session sent|The following is the Codex|Reviewed Codex session|The Codex agent has|Assess the exact|Planned action JSON|Some conversation entries|Continue working toward|Tedix [^\n]{1,120}? replied for the user|No response requested|Reply OK\b)/i;
/** Test and harness prompts about the agent setup itself, not the person's work. */
const META_PROMPT =
	/\b(without (?:using )?tools|use no tools|report only|reply (?:only )?with|respond only|say only|tedix context received)\b/i;
const LOG_LINE =
	/^\s*(?:at\s+\S+|\d{4}-\d{2}-\d{2}[T ]\d|\[[A-Za-z0-9:._ -]{1,40}\]|[{}[\],]|"[^"]+":|\$\s|>\s|[\w./-]+:\d+(?::\d+)?\b|(?:error|warn(?:ing)?|info|debug|trace)\b[:\]]|[│├└─┌┐┘┬┴┼|+-]{3,}|\d+\s+(?:passed|failed)|✓|✗|×)/i;

export const sha = (value: string) =>
	createHash("sha256").update(value).digest("hex").slice(0, 16);

/** Extra scrubbing on top of the hooks' secret patterns. */
export function scrub(text: string, home = homedir()): string {
	return (
		text
			.replace(/pass:\/\/\S+/g, "[secret ref]")
			.replace(/([a-z][\w+.-]*:\/\/)[^/\s]+@/gi, "$1[redacted]@")
			.replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, "[email]")
			.replace(/(https?:\/\/[^\s?#)]+)[?#][^\s)]*/g, "$1")
			.replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, "[redacted]")
			.replace(/\b[a-f0-9]{32,}\b/gi, "[redacted]")
			// Random-looking mixed-case-and-digit runs are treated as credentials.
			.replace(
				/\b(?=[A-Za-z0-9]*\d)(?=[A-Za-z0-9]*[a-z])(?=[A-Za-z0-9]*[A-Z])[A-Za-z0-9]{24,}\b/g,
				"[redacted]",
			)
			.split(home)
			.join("~")
	);
}

function bounded(text: string, limit: number, keep: "head" | "tail"): string {
	const [value] = redact(scrub(text), limit, keep);
	return value;
}

/**
 * The person's own words in a user turn, of any length, or null when the turn
 * is host or hook injection, a slash command, an interruption or a pasted log.
 */
export function humanText(raw: string): string | null {
	let text = raw;
	const request = text.lastIndexOf("## My request");
	if (request >= 0) text = text.slice(text.indexOf("\n", request) + 1);
	text = text
		// Claude Code does not always close a paste block: drop it to the end.
		.replace(/<pasted_content[^>]*>[\s\S]*?(?:<\/pasted_content>|$)/g, "")
		.replace(/<([A-Za-z_][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g, "")
		.replace(/<image [^>]*>/g, "")
		.replace(/```[\s\S]*?(?:```|$)/g, "")
		.split("\n")
		.filter(
			(line) =>
				!/^#+ Files (?:mentioned|pasted) by the user/i.test(line) &&
				!/^## .{1,200}: (?:\/|~)/.test(line) &&
				!/^Image attachment:/i.test(line),
		)
		.join("\n")
		.trim();
	if (
		!text ||
		INJECTED.test(text) ||
		META_PROMPT.test(text) ||
		/^\[Request interrupted/.test(text)
	)
		return null;
	const lines = text.split("\n").filter((line) => line.trim());
	if (
		lines.length >= 6 &&
		lines.filter((line) => LOG_LINE.test(line)).length * 2 >= lines.length
	)
		return null;
	return text;
}

const HOST_BLOCK =
	/<(pasted_content|system-reminder|task-notification|user-prompt-submit-hook|command-(?:name|message|args)|local-command-(?:stdout|stderr|caveat)|bash-(?:input|stdout|stderr))\b[^>]*>[\s\S]*?(?:<\/\1>|$)/g;

/**
 * What is left of a submitted prompt that `humanText` dropped, when the person
 * may still have typed an ask in it: inside a code fence or a tag pair, or
 * beside a pasted log. Null for host blocks, host phrases and test prompts.
 */
export function typedRemainder(raw: string): string | null {
	const text = raw
		.replace(HOST_BLOCK, "")
		.replace(/<image [^>]*>/g, "")
		.trim();
	if (
		!/[\p{L}\p{N}]/u.test(text) ||
		/^\[Request interrupted/.test(text) ||
		META_PROMPT.test(text) ||
		INJECTED.test(text.replace(/^(?:\s|<[^>\n]*>|```[\w-]*|[<{[>])+/, ""))
	)
		return null;
	return text;
}

/** A reply long enough to teach something on its own. */
export function humanReply(raw: string): string | null {
	const text = humanText(raw);
	return text && text.length >= MIN_REPLY_CHARS ? text : null;
}

function agentText(raw: string): string {
	return raw
		.replace(/<([A-Za-z_][\w-]*)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g, "")
		.replace(/```[\s\S]*?(?:```|$)/g, "[code]")
		.replace(/\s+/g, " ")
		.trim();
}

export function textParts(content: unknown, type: string): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(part) => part && part.type === type && typeof part.text === "string",
		)
		.map((part) => part.text as string)
		.join("\n");
}

export function parseLines(path: string): Json[] {
	if (statSync(path).size > MAX_FILE_BYTES) return [];
	const rows: Json[] = [];
	for (const line of readFileSync(path, "utf8").split("\n")) {
		if (!line) continue;
		try {
			const value = JSON.parse(line);
			if (value && typeof value === "object") rows.push(value);
		} catch {
			/* A torn final line of a live session. */
		}
	}
	return rows;
}

export interface ParsedSession {
	harness: Harness;
	sessionId: string;
	cwd: string | null;
	/** Git origin the host recorded, when it did. */
	origin: string | null;
	branch: string | null;
	/** The host's own short session title (Claude Code ai-title or a custom title). */
	title: string | null;
	pairs: Array<{
		turnId: string;
		occurredAt: string;
		agentMessage: string;
		reply: string;
	}>;
	/** Why the whole session was skipped, if it was. */
	skipped?: "subagent" | "automation" | "empty";
}

function pair(
	agent: string,
	reply: string,
	turnId: string,
	occurredAt: string,
): ParsedSession["pairs"][number] {
	return {
		turnId,
		occurredAt,
		agentMessage: bounded(agentText(agent), AGENT_CHARS, "tail"),
		reply: bounded(reply, REPLY_CHARS, "head"),
	};
}

/** One Claude Code transcript (`~/.claude/projects/<dir>/<session>.jsonl`). */
export function parseClaudeSession(rows: Json[]): ParsedSession {
	const session: ParsedSession = {
		harness: "claude-code",
		sessionId: "",
		cwd: null,
		origin: null,
		branch: null,
		title: null,
		pairs: [],
	};
	let agent = "";
	let agentId: unknown;
	let customTitle: string | null = null;
	for (const row of rows) {
		if (typeof row.sessionId === "string" && !session.sessionId)
			session.sessionId = row.sessionId;
		if (row.type === "ai-title" && typeof row.aiTitle === "string")
			session.title = row.aiTitle;
		if (row.type === "custom-title" && typeof row.customTitle === "string")
			customTitle = row.customTitle;
		if (typeof row.cwd === "string") session.cwd = row.cwd;
		if (typeof row.gitBranch === "string" && row.gitBranch)
			session.branch = row.gitBranch;
		if (row.isSidechain) continue;
		if (typeof row.entrypoint === "string" && row.entrypoint.startsWith("sdk"))
			return { ...session, pairs: [], skipped: "automation" };
		const message = row.message;
		if (row.type === "assistant" && message) {
			const text = textParts(message.content, "text").trim();
			if (!text) continue;
			agent = message.id && message.id === agentId ? `${agent}\n${text}` : text;
			agentId = message.id;
			continue;
		}
		if (row.type !== "user" || !message || row.isMeta || row.isCompactSummary)
			continue;
		if (row.toolUseResult) continue;
		const content = message.content;
		if (
			Array.isArray(content) &&
			content.some((part) => part?.type === "tool_result")
		)
			continue;
		const kind = row.origin?.kind;
		if (kind !== undefined && kind !== "human") continue;
		const reply = humanReply(textParts(content, "text"));
		if (!reply || !agent || typeof row.timestamp !== "string") continue;
		session.pairs.push(
			pair(agent, reply, String(row.uuid ?? row.timestamp), row.timestamp),
		);
		agent = "";
	}
	session.title ??= customTitle;
	if (!session.sessionId) return { ...session, skipped: "empty" };
	return session;
}

/** One Codex rollout (`~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`). */
export function parseCodexSession(rows: Json[]): ParsedSession {
	const session: ParsedSession = {
		harness: "codex",
		sessionId: "",
		cwd: null,
		origin: null,
		branch: null,
		title: null,
		pairs: [],
	};
	const meta = rows.find((row) => row.type === "session_meta")?.payload;
	if (!meta) return { ...session, skipped: "empty" };
	// A fork replays its parent's turns: key them by the root session so a
	// re-import is idempotent across both files.
	session.sessionId = String(meta.session_id ?? meta.id ?? "");
	session.cwd = typeof meta.cwd === "string" ? meta.cwd : null;
	session.origin =
		typeof meta.git?.repository_url === "string"
			? meta.git.repository_url
			: null;
	session.branch =
		typeof meta.git?.branch === "string" ? meta.git.branch : null;
	const source = meta.thread_source;
	if (
		(typeof meta.source === "object" && meta.source?.subagent) ||
		source === "subagent" ||
		source === "guardian_review"
	)
		return { ...session, skipped: "subagent" };
	if (source !== undefined && source !== null && source !== "user")
		return { ...session, skipped: "automation" };
	let agent = "";
	for (const row of rows) {
		const payload = row.payload;
		if (row.type !== "response_item" || payload?.type !== "message") continue;
		if (payload.role === "assistant") {
			const text = textParts(payload.content, "output_text").trim();
			if (text) agent = text;
			continue;
		}
		if (payload.role !== "user" || typeof row.timestamp !== "string") continue;
		const reply = humanReply(textParts(payload.content, "input_text"));
		if (!reply || !agent) continue;
		session.pairs.push(
			pair(agent, reply, `${row.timestamp}#${sha(reply)}`, row.timestamp),
		);
		agent = "";
	}
	if (!session.sessionId) return { ...session, skipped: "empty" };
	return session;
}

function jsonlFiles(directory: string, depth: number): string[] {
	if (!existsSync(directory)) return [];
	const out: string[] = [];
	for (const entry of readdirSync(directory, { withFileTypes: true })) {
		const path = join(directory, entry.name);
		if (entry.isDirectory() && depth > 0)
			out.push(...jsonlFiles(path, depth - 1));
		else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path);
	}
	return out;
}

/** Top-level transcripts only: sub-agent transcripts live in subdirectories. */
export function sessionFiles(home = homedir()): SessionFile[] {
	const claude = join(home, ".claude", "projects");
	const codex = join(home, ".codex");
	return [
		...(existsSync(claude)
			? readdirSync(claude, { withFileTypes: true })
					.filter((entry) => entry.isDirectory())
					.flatMap((entry) => jsonlFiles(join(claude, entry.name), 0))
			: []
		).map((path) => ({ harness: "claude-code" as const, path })),
		...[
			...jsonlFiles(join(codex, "sessions"), 4),
			...jsonlFiles(join(codex, "archived_sessions"), 0),
		].map((path) => ({ harness: "codex" as const, path })),
	];
}
