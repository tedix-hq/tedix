/**
 * Deterministic facts from every local agent session, for `tedix learn
 * profile`: what the person asked, what ran (tools, commands, MCP and Code
 * Mode calls, skills), what was produced (files written, commits, artifacts,
 * Tedix outputs and Work), what failed, and when. Nothing here calls a model
 * or the network, and nothing here leaves the machine; only the summaries
 * built from these facts are uploaded (see learn-profile.ts).
 *
 * Unlike the decision import, profile extraction streams transcripts without
 * limiting total file size. Supervisor runs of a Work Item are kept as work
 * runs so they can be distinguished from interactive sessions.
 */
import { basename, join } from "node:path";
import { commandHead } from "./learn-analyze-signals";
import { FactCollector } from "./learn-fact-collector";
import { cleanFactText } from "./learn-fact-helpers";
import { bump, UUID_PATTERN, type SessionFacts } from "./learn-facts";
import { repoWebUrl } from "./learn-repository";
import { humanText, textParts } from "./learn-sessions";
import {
	streamRows,
	type TranscriptFile,
	type TranscriptRow,
} from "./learn-transcripts";

const WORK_RUN = new RegExp(
	`^(?:Continue|Resume|Execute|Work on) Tedix Work Item (${UUID_PATTERN})`,
	"i",
);

/** One Claude Code transcript, streamed. */
export async function claudeFacts(
	file: TranscriptFile,
	rows: AsyncIterable<TranscriptRow> | Iterable<TranscriptRow> = streamRows(
		file.path,
	),
): Promise<SessionFacts | null> {
	const c = new FactCollector(file);
	const f = c.facts;
	let entry: string | null = null;
	let agentId = "";
	let customTitle: string | null = null;
	let firstUser = true;
	const uses = new Map<string, string>();
	for await (const row of rows) {
		if (typeof row.sessionId === "string" && !f.sessionId)
			f.sessionId = row.sessionId;
		if (typeof row.agentId === "string" && !agentId) agentId = row.agentId;
		if (row.type === "ai-title" && typeof row.aiTitle === "string")
			f.title = row.aiTitle;
		if (row.type === "custom-title" && typeof row.customTitle === "string")
			customTitle = row.customTitle;
		if (typeof row.cwd === "string" && !f.cwd) f.cwd = row.cwd;
		if (
			typeof row.gitBranch === "string" &&
			row.gitBranch &&
			row.gitBranch !== "HEAD"
		)
			f.branch = row.gitBranch;
		if (typeof row.entrypoint === "string" && !entry) entry = row.entrypoint;
		c.time(row.timestamp);
		const message = row.message;
		if (row.type === "assistant" && Array.isArray(message?.content)) {
			for (const part of message.content) {
				if (part?.type === "text" && typeof part.text === "string")
					c.agent(part.text);
				if (part?.type !== "tool_use") continue;
				const name = String(part.name ?? "tool");
				uses.set(
					String(part.id),
					name === "Bash"
						? commandHead(String(part.input?.command ?? ""))
						: name,
				);
				c.tool(name, part.input);
			}
			continue;
		}
		if (row.type !== "user" || !message || row.isMeta || row.isCompactSummary)
			continue;
		const content = message.content;
		if (
			Array.isArray(content) &&
			content.some((p) => p?.type === "tool_result")
		) {
			for (const part of content) {
				if (part?.type !== "tool_result") continue;
				const head = uses.get(String(part.tool_use_id)) ?? "tool";
				c.output(textParts(part.content, "text"), part.is_error === true, head);
			}
			continue;
		}
		if (row.toolUseResult) continue;
		const text = textParts(content, "text");
		if (firstUser && (file.subagent || entry?.startsWith("sdk"))) {
			firstUser = false;
			c.briefFrom(text);
			continue;
		}
		firstUser = false;
		const kind = row.origin?.kind;
		if (kind !== undefined && kind !== "human") continue;
		c.ask(text, row.timestamp);
	}
	if (!f.sessionId) return null;
	f.title ??= customTitle;
	if (file.subagent) {
		f.kind = "subagent";
		f.parent = basename(join(file.path, "..", ".."));
	} else if (entry?.startsWith("sdk")) {
		const run = f.brief ? WORK_RUN.exec(f.brief) : null;
		f.kind = run ? "work-run" : "automation";
		if (run) bump(f.workItems, run[1]!.toLowerCase(), 3);
	}
	f.key = `claude-code:${f.sessionId}${file.subagent ? `:${agentId || basename(file.path, ".jsonl")}` : ""}`;
	return c.finish();
}

/** One Codex rollout, streamed. */
export async function codexFacts(
	file: TranscriptFile,
	rows: AsyncIterable<TranscriptRow> | Iterable<TranscriptRow> = streamRows(
		file.path,
	),
	goals?: Map<string, string>,
	names?: Map<string, string>,
): Promise<SessionFacts | null> {
	const c = new FactCollector(file);
	const f = c.facts;
	const calls = new Map<string, string>();
	let meta: TranscriptRow | null = null;
	let firstUser = true;
	for await (const row of rows) {
		const payload = row.payload;
		if (row.type === "session_meta" && payload && !meta) {
			meta = payload;
			f.sessionId = String(payload.session_id ?? payload.id ?? "");
			f.cwd = typeof payload.cwd === "string" ? payload.cwd : null;
			f.branch =
				typeof payload.git?.branch === "string" ? payload.git.branch : null;
			f.repoUrl = repoWebUrl(payload.git?.repository_url ?? null);
			f.repository = f.repoUrl ? basename(f.repoUrl) : null;
			const source = payload.thread_source;
			if (
				(typeof payload.source === "object" && payload.source?.subagent) ||
				source === "subagent" ||
				source === "guardian_review"
			) {
				f.kind = "subagent";
				const parent =
					payload.source?.subagent?.thread_spawn?.parent_thread_id ??
					payload.forked_from_id ??
					payload.parent_thread_id;
				f.parent = typeof parent === "string" ? parent : null;
			} else if (source !== undefined && source !== null && source !== "user")
				f.kind = "automation";
			continue;
		}
		c.time(row.timestamp);
		if (row.type === "event_msg" && payload?.type === "thread_goal_updated") {
			const objective = payload.goal?.objective ?? payload.objective;
			if (typeof objective === "string")
				f.title = cleanFactText(objective, 160);
		}
		if (row.type !== "response_item" || !payload) continue;
		if (payload.type === "message") {
			if (payload.role === "assistant")
				c.agent(textParts(payload.content, "output_text"));
			if (payload.role !== "user") continue;
			const text = textParts(payload.content, "input_text");
			if (firstUser && f.kind === "subagent") {
				firstUser = false;
				c.briefFrom(humanText(text) ?? text);
				continue;
			}
			firstUser = false;
			c.ask(text, row.timestamp);
			continue;
		}
		if (
			payload.type === "function_call" ||
			payload.type === "custom_tool_call"
		) {
			const name = String(payload.name ?? "tool");
			calls.set(String(payload.call_id), name);
			c.codexTool(name, payload.arguments ?? payload.input);
			continue;
		}
		if (
			payload.type === "function_call_output" ||
			payload.type === "custom_tool_call_output"
		) {
			const head = calls.get(String(payload.call_id)) ?? "tool";
			const output =
				typeof payload.output === "string"
					? payload.output
					: textParts(payload.output, "input_text");
			const exit = /^(?:Exit code:?|Process exited with code) (-?\d+)/m.exec(
				output,
			)?.[1];
			const failed =
				(exit !== undefined && exit !== "0" && exit !== "1") ||
				output.startsWith("Script failed");
			c.output(output, failed, head);
		}
	}
	if (!f.sessionId) return null;
	const goal = goals?.get(f.sessionId);
	if (goal) f.title = cleanFactText(goal, 160);
	f.title ??= names?.get(f.sessionId) ?? null;
	f.key = `codex:${f.sessionId}${f.kind === "subagent" ? ":sub" : ""}`;
	return c.finish();
}
