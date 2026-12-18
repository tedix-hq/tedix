import type { TranscriptFile } from "./learn-transcripts";

type SessionKind = "interactive" | "work-run" | "subagent" | "automation";

export interface SessionFacts {
	/** harness:sessionId, plus :agent for a sub-agent transcript. */
	key: string;
	harness: TranscriptFile["harness"];
	sessionId: string;
	kind: SessionKind;
	/** The session that started this sub-agent, when known. */
	parent: string | null;
	cwd: string | null;
	repository: string | null;
	/** Normalized web origin of the repository, for commit links. */
	repoUrl: string | null;
	branch: string | null;
	title: string | null;
	/** What a sub-agent or a work run was asked to do (not typed by the person). */
	brief: string | null;
	from: string;
	to: string;
	/** Minutes with activity, counting gaps under 15 minutes. */
	activeMinutes: number;
	/** What the person typed, bounded; first and last turns kept. */
	asks: Array<{ text: string; at: string }>;
	askCount: number;
	/** Local hour of day of each ask, for working-hours patterns. */
	hours: number[];
	/** The agent's last words, bounded: how the session ended. */
	lastAgent: string;
	tools: Record<string, number>;
	/** MCP tools as server.tool, and Tedix Code Mode callables as tedix:ns.tool. */
	mcp: Record<string, number>;
	skills: Record<string, number>;
	commands: Record<string, number>;
	filesWritten: string[];
	commits: Array<{ sha: string; subject: string }>;
	pushes: number;
	urls: string[];
	searches: string[];
	workItems: Record<string, number>;
	outputs: string[];
	artifacts: string[];
	cliWorkspaces: string[];
	delegated: string[];
	errors: Array<{ head: string; error: string }>;
	errorCount: number;
	toolCalls: number;
	/** Sub-agent transcripts folded into this session. */
	subagents: number;
}

export const UUID_PATTERN =
	"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

export const bump = (record: Record<string, number>, key: string, by = 1) => {
	record[key] = (record[key] ?? 0) + by;
};

/** Fold sub-agent transcripts into the session that started them. */
export function foldSubagents(all: SessionFacts[]): SessionFacts[] {
	const byId = new Map<string, SessionFacts>();
	const commitKey = ({ sha, subject }: SessionFacts["commits"][number]) =>
		sha ? `sha:${sha}` : `subject:${subject}`;
	for (const f of all) if (f.kind !== "subagent") byId.set(f.sessionId, f);
	const out: SessionFacts[] = [];
	for (const f of all) {
		const parent =
			f.kind === "subagent" && f.parent ? byId.get(f.parent) : undefined;
		if (!parent) {
			if (f.kind !== "subagent" || f.toolCalls || f.askCount) out.push(f);
			continue;
		}
		parent.subagents++;
		parent.toolCalls += f.toolCalls;
		parent.errorCount += f.errorCount;
		for (const [k, v] of Object.entries(f.tools)) bump(parent.tools, k, v);
		for (const [k, v] of Object.entries(f.mcp)) bump(parent.mcp, k, v);
		for (const [k, v] of Object.entries(f.skills)) bump(parent.skills, k, v);
		for (const [k, v] of Object.entries(f.commands))
			bump(parent.commands, k, v);
		for (const [k, v] of Object.entries(f.workItems))
			bump(parent.workItems, k, v);
		const merge = <T>(a: T[], b: T[], cap: number) =>
			[...new Set([...a, ...b])].slice(0, cap);
		parent.filesWritten = merge(parent.filesWritten, f.filesWritten, 300);
		parent.outputs = merge(parent.outputs, f.outputs, 60);
		parent.artifacts = merge(parent.artifacts, f.artifacts, 60);
		parent.urls = merge(parent.urls, f.urls, 80);
		parent.cliWorkspaces = merge(parent.cliWorkspaces, f.cliWorkspaces, 20);
		const commits = new Set(parent.commits.map(commitKey));
		for (const commit of f.commits) {
			const key = commitKey(commit);
			if (commits.has(key)) continue;
			commits.add(key);
			parent.commits.push(commit);
		}
		parent.pushes += f.pushes;
		parent.errors.push(
			...f.errors.slice(0, Math.max(0, 60 - parent.errors.length)),
		);
		if (f.to > parent.to) parent.to = f.to;
		if (f.from && f.from < parent.from) parent.from = f.from;
	}
	return out;
}

/** A session too small to say anything: a probe, a "Reply OK", an empty start. */
export function trivial(f: SessionFacts): boolean {
	const asked = f.asks.map((a) => a.text).join(" ");
	return (
		f.toolCalls < 3 &&
		f.askCount <= 1 &&
		asked.length < 120 &&
		!f.commits.length
	);
}
