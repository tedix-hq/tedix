import { homedir } from "node:os";
import { join, dirname } from "node:path";
import {
	existsSync,
	readFileSync,
	mkdirSync,
	writeFileSync,
	renameSync,
} from "node:fs";
import { createHash } from "node:crypto";
import { parseLearningDate } from "./learn-options";
import { parseLines } from "./learn-sessions";
import { type OrganizationTarget } from "./agent-context-targets";
import {
	type Json,
	jaccard,
	type Proposal,
	words,
} from "./learn-context-candidates";
import { type AskedProposal, listProposalsSource } from "./learn-proposals";
import type { RunModel } from "./learn-analyze-models";
import type { ReadJson } from "./hooks/cli-json-read";
import { unknownOptionError } from "./unknown-option";

// ---------------------------------------------------------------------------
// Local sources beside the transcripts
// ---------------------------------------------------------------------------

/** Codex thread names (`~/.codex/session_index.jsonl`), newest name wins. */
export function codexThreadNames(home = homedir()): Map<string, string> {
	const names = new Map<string, string>();
	const path = join(home, ".codex", "session_index.jsonl");
	if (!existsSync(path)) return names;
	for (const row of parseLines(path))
		if (typeof row.id === "string" && typeof row.thread_name === "string")
			names.set(row.id, row.thread_name);
	return names;
}

/** Codex thread goals (`~/.codex/goals_1.sqlite`), read-only; empty when absent. */
export async function codexGoals(
	home = homedir(),
): Promise<Map<string, string>> {
	const goals = new Map<string, string>();
	const path = join(home, ".codex", "goals_1.sqlite");
	if (!existsSync(path)) return goals;
	try {
		const { Database } = await import("bun:sqlite");
		const db = new Database(path, { readonly: true });
		try {
			for (const row of db
				.query("select thread_id, objective from thread_goals")
				.all() as Array<{ thread_id: string; objective: string }>)
				goals.set(row.thread_id, row.objective);
		} finally {
			db.close();
		}
	} catch {
		/* Another Codex version, or locked: goals are optional. */
	}
	return goals;
}

export function stateDirectory(env = process.env, home = homedir()): string {
	return join(env.TEDIX_CONFIG_DIR || join(home, ".tedix"), "learn");
}

const CACHE_ENTRIES = 2000;

/**
 * The model's earlier answer to the same prompt, so a re-run over the same
 * sessions proposes the same things instead of a fresh sample. Kept on this
 * machine beside the proposals; a dry run reads it but never writes it.
 */
export function cachedModel(
	runModel: RunModel,
	path: string,
	persist: boolean,
): { run: RunModel; save: () => void } {
	let cache: Record<string, string> = {};
	try {
		cache = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		/* First run. */
	}
	let dirty = false;
	return {
		run: async (prompt) => {
			const key = createHash("sha256").update(prompt).digest("hex");
			const hit = cache[key];
			if (hit !== undefined) return hit;
			const answer = await runModel(prompt);
			cache[key] = answer;
			dirty = true;
			return answer;
		},
		save: () => {
			if (!persist || !dirty) return;
			const keys = Object.keys(cache);
			for (const key of keys.slice(0, Math.max(0, keys.length - CACHE_ENTRIES)))
				delete cache[key];
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const temp = `${path}.${process.pid}.tmp`;
			writeFileSync(temp, JSON.stringify(cache), { mode: 0o600 });
			renameSync(temp, path);
		},
	};
}

/** Already in the member's inbox (any state), by key or a near-identical title. */
export function askedFor(
	proposal: Pick<Proposal, "key" | "title">,
	asked: AskedProposal[],
): AskedProposal | undefined {
	const set = new Set(words(proposal.title));
	return (
		asked.find((a) => a.key === proposal.key) ??
		asked.find((a) => jaccard(new Set(words(a.title)), set) >= 0.6)
	);
}

export function contextOptions(
	command: string,
	args: string[],
	allowed: string[],
) {
	const options = {
		dryRun: false,
		json: false,
		noModel: false,
		withModel: false,
		wait: false,
		worker: false,
		since: undefined as string | undefined,
		accept: undefined as string | undefined,
		reject: undefined as string | undefined,
	};
	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (!allowed.includes(arg)) throw unknownOptionError(command, arg, allowed);
		const value = () => {
			const next = args[++i];
			if (!next || next.startsWith("--"))
				throw new Error(`${arg} needs a value`);
			return next;
		};
		if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--json") options.json = true;
		else if (arg === "--no-model") options.noModel = true;
		else if (arg === "--with-model") options.withModel = true;
		else if (arg === "--wait") options.wait = true;
		else if (arg === "--worker") options.worker = true;
		else if (arg === "--since") {
			const since = parseLearningDate(value(), "--since");
			options.since = since.toISOString();
		} else if (arg === "--accept") options.accept = value();
		else if (arg === "--reject") options.reject = value();
	}
	return options;
}

function codeCommand(target: OrganizationTarget): string[] {
	return [
		"-w",
		target.workspace,
		...(target.organization ? ["--organization", target.organization] : []),
		"code",
	];
}

const MATCH_TIMEOUT_MS = 240_000;

export function caller(read: ReadJson, target: OrganizationTarget) {
	return async (source: string): Promise<Json> => {
		const result = await read(codeCommand(target), MATCH_TIMEOUT_MS, source);
		// Code Mode reports a failed tool call as a value, not an exit code.
		if (result.ok === false)
			throw new Error(String(result.error ?? "tool call failed"));
		return result;
	};
}

export async function askedProposals(
	call: (source: string) => Promise<Json>,
	openOnly: boolean,
): Promise<{
	me: { id: string; name: string } | null;
	rows: AskedProposal[];
	truncated: boolean;
}> {
	const result = await call(listProposalsSource(openOnly));
	if (!Array.isArray(result.rows))
		throw new Error("reading your inbox returned no rows");
	return {
		me: result.me ?? null,
		rows: result.rows,
		truncated: result.truncated === true,
	};
}

function where(p: Proposal): string {
	return p.projectKey ?? p.projectId?.slice(0, 8) ?? "no project";
}

export function renderTarget(key: string, entry: Json): string[] {
	if (entry.error) return [`${key}: ${entry.error}`];
	const lines = [
		`${key}: ${entry.sessions} sessions, ${entry.candidates} topics`,
	];
	if (entry.tracked.length) {
		lines.push(
			`  Already on the board (${entry.tracked.length}), nothing to file:`,
		);
		for (const p of entry.tracked as Proposal[])
			lines.push(
				`    - ${p.title} -> ${p.workTitle ? `${p.workTitle} (${p.workId!.slice(0, 8)}, ${p.workDisposition})` : `project ${where(p)}`}`,
			);
	}
	if (entry.proposals.length) {
		lines.push(
			entry.published
				? `  Proposed (${entry.proposals.length}), now in your Tedix inbox; nothing reaches the board until you accept:`
				: `  Proposed (${entry.proposals.length}); nothing reaches the board until you accept:`,
			...renderProposals(entry.proposals),
		);
	}
	if (entry.unplaced.length) {
		lines.push(`  Not filed (${entry.unplaced.length}):`);
		for (const p of entry.unplaced as Proposal[])
			lines.push(`    - ${p.title} (${p.reason})`);
	}
	if (entry.alreadyDecided)
		lines.push(
			`  Asked or decided earlier and not asked again: ${entry.alreadyDecided}`,
		);
	return lines;
}

function renderProposals(proposals: Proposal[]): string[] {
	return proposals.flatMap((p, i) => [
		`    ${i + 1}. ${p.children?.length ? `New epic: ${p.title} (${p.children.length} tasks)` : p.title} -> ${where(p)} (${p.sessions} session${p.sessions === 1 ? "" : "s"}, ${p.from} to ${p.to})${p.nearest ? `; closest existing: ${p.nearest.title.slice(0, 80)}` : ""}`,
		...(p.children ?? []).map((c) => `         - ${c.title}`),
	]);
}
