import type { SessionFacts } from "./learn-facts";
import type { RunModel } from "./learn-analyze-models";
import { words } from "./learn-context-candidates";
import {
	sha,
	type SessionSummary,
	day,
	one,
	countMap,
} from "./learn-profile-digest";
import { parseJson } from "./learn-profile-model";
import { type Board, linkWorkstream } from "./learn-profile-board";
import { weigh } from "./learn-profile-workstream-order";
import type {
	Workstream,
	WorkstreamIdentity,
	WorkstreamPart,
} from "./learn-profile-workstream-types";

/** Most workstreams a profile shows; finer threads become sub-bullets. */
export const MAX_WORKSTREAMS = 12;

/** What the model is asked to merge down to. */
const TARGET_WORKSTREAMS = 10;

function workstream(
	name: string,
	description: string,
	parts: Array<{ name: string; sessions: SessionFacts[] }>,
	summaries: Map<string, SessionSummary>,
): Workstream {
	const sessions = [...new Set(parts.flatMap((p) => p.sessions))].sort((a, b) =>
		a.to < b.to ? 1 : -1,
	);
	const times = sessions
		.flatMap((f) => [f.from, f.to])
		.filter(Boolean)
		.sort();
	const byName = new Map<string, WorkstreamPart>();
	for (const part of parts) {
		const key = part.name.toLowerCase();
		const prior = byName.get(key);
		if (prior) prior.sessions.push(...part.sessions);
		else
			byName.set(key, {
				name: part.name,
				sessions: [...part.sessions],
				line: "",
			});
	}
	return {
		key: `ws:${sha(
			sessions
				.map((f) => f.key)
				.sort()
				.join("|"),
		)}`,
		name,
		description,
		sessions,
		parts: [...byName.values()]
			.map((part) => ({
				...part,
				sessions: [...new Set(part.sessions)].sort((a, b) =>
					a.to < b.to ? 1 : -1,
				),
			}))
			.sort(
				(a, b) =>
					weigh(b.sessions, summaries).weight -
					weigh(a.sessions, summaries).weight,
			),
		from: times[0] ?? "",
		to: times[times.length - 1] ?? "",
		...weigh(sessions, summaries),
		status: "active",
		state: "",
		next: "",
		openLoops: [],
		items: [],
	};
}

export const GROUP_PROMPT = `Below are one person's agent sessions, one per line: number, date, repository, a suggested workstream name, then the goal and its status.
Group them into threads of work: a feature, a fix campaign, a customer task or a recurring duty (for example "billing exports" or "Acme onboarding"). Use the narrowest grouping that still collects related sessions, and at most 30 threads in all; put a one-off with the thread it serves, or in "Misc" if none fits.
Return ONLY JSON, no prose: [{"name":"<2-5 words>","description":"<one sentence: what this thread is>","sessions":[<numbers>]}]. Every session number appears exactly once.

`;

const GROUP_CHUNK = 220;

/** Fine threads of work, one per model group; merged later into workstreams. */
export async function groupWorkstreams(
	sessions: SessionFacts[],
	summaries: Map<string, SessionSummary>,
	run: RunModel,
): Promise<Workstream[]> {
	const groups: Array<{
		name: string;
		description: string;
		members: SessionFacts[];
	}> = [];
	const place = (
		name: string,
		description: string,
		members: SessionFacts[],
	) => {
		const set = new Set(words(name));
		const same = groups.find((g) => {
			const other = new Set(words(g.name));
			let shared = 0;
			for (const w of set) if (other.has(w)) shared++;
			return shared / (set.size + other.size - shared || 1) >= 0.6;
		});
		if (same) same.members.push(...members);
		else groups.push({ name, description, members: [...members] });
	};
	const ordered = [...sessions].sort((a, b) => (a.from < b.from ? -1 : 1));
	for (let i = 0; i < ordered.length; i += GROUP_CHUNK) {
		const chunk = ordered.slice(i, i + GROUP_CHUNK);
		const lines = chunk.map((f, j) => {
			const s = summaries.get(f.key);
			return `${j + 1}. ${day(f.from)} | ${f.repository ?? "-"} | ${s?.workstream ?? "?"} | ${s?.goal ?? f.title ?? ""} (${s?.status ?? "unclear"})`;
		});
		let parsed: unknown = null;
		try {
			parsed = parseJson(await run(GROUP_PROMPT + lines.join("\n")), "[");
		} catch {
			parsed = null;
		}
		const used = new Set<number>();
		if (Array.isArray(parsed))
			for (const raw of parsed) {
				const members = (Array.isArray(raw?.sessions) ? raw.sessions : [])
					.map(Number)
					.filter((n: number) => chunk[n - 1] && !used.has(n));
				for (const n of members) used.add(n);
				if (!members.length) continue;
				place(
					one(String(raw.name ?? "Misc"), 60) || "Misc",
					one(String(raw.description ?? ""), 240),
					members.map((n: number) => chunk[n - 1]!),
				);
			}
		// Whatever the model left out keeps its own suggested name.
		chunk.forEach((f, j) => {
			if (!used.has(j + 1))
				place(summaries.get(f.key)?.workstream ?? "Misc", "", [f]);
		});
	}
	return groups.map((g) =>
		workstream(
			g.name,
			g.description,
			[{ name: g.name, sessions: g.members }],
			summaries,
		),
	);
}

export const MERGE_PROMPT = `Below are one person's threads of work, numbered, already clustered where the evidence (same board project, same Work Items, same repository) joins them. Each line: number, the thread names in it, days worked, last day, repository, board project.
Merge them into the person's main workstreams: at most ${TARGET_WORKSTREAMS}, each a durable body of work a colleague would recognise, such as a product area, a customer or an initiative. Merge whole numbered clusters only; never split one. Name each in 2-4 plain words, specific to this person's work, never a generic name like "Tedix work" or "Misc".
Return ONLY JSON, no prose: [{"name":"<2-4 words>","description":"<one sentence: what this body of work is and for whom>","clusters":[<numbers>]}]. Every number appears exactly once.

`;

/**
 * Merge fine threads into at most MAX_WORKSTREAMS workstreams. A thread
 * keeps its previously assigned sessions, even when the model groups them
 * differently. Only new sessions are assigned by a majority or merged afresh.
 */
export async function mergeWorkstreams(
	fine: Workstream[],
	summaries: Map<string, SessionSummary>,
	board: Pick<Board, "items" | "projects">,
	run: RunModel,
	prior: Record<string, WorkstreamIdentity> = {},
): Promise<Workstream[]> {
	const owner = new Map<string, string>();
	for (const [id, entry] of Object.entries(prior))
		for (const key of entry.sessions) owner.set(key, id);
	const anchored = new Map<string, Workstream[]>();
	const rest: Workstream[] = [];
	for (const w of fine) {
		const [majority, votes] =
			countMap(w.sessions.map((f) => owner.get(f.key) ?? ""))[0] ?? [];
		const groups = new Map<string, SessionFacts[]>();
		for (const f of w.sessions) {
			const id =
				owner.get(f.key) ??
				(majority && votes! * 2 > w.sessions.length ? majority : "");
			groups.set(id, [...(groups.get(id) ?? []), f]);
		}
		for (const [id, sessions] of groups) {
			const keys = new Set(sessions.map((f) => f.key));
			const part = workstream(
				w.name,
				w.description,
				w.parts
					.map((p) => ({
						...p,
						sessions: p.sessions.filter((f) => keys.has(f.key)),
					}))
					.filter((p) => p.sessions.length),
				summaries,
			);
			if (id) anchored.set(id, [...(anchored.get(id) ?? []), part]);
			else rest.push(part);
		}
	}
	if (!anchored.size) return mergeFresh(fine, summaries, board, run);
	const merged = [
		...[...anchored].map(([id, members]) =>
			workstream(
				prior[id]!.name,
				prior[id]!.description,
				members.flatMap((w) => w.parts),
				summaries,
			),
		),
		...(rest.length ? await mergeFresh(rest, summaries, board, run) : []),
	].sort((a, b) => b.weight - a.weight);
	if (merged.length > MAX_WORKSTREAMS) {
		const tail = merged.splice(MAX_WORKSTREAMS - 1);
		merged.push(
			workstream(
				"Other work",
				"Smaller threads that fit no main workstream.",
				tail.flatMap((w) => w.parts),
				summaries,
			),
		);
	}
	for (const w of merged) linkWorkstream(w, board);
	return merged;
}

/**
 * Merge fine threads afresh: evidence first (shared board project, shared
 * Work Items, a repository of their own), then the model names and merges
 * the clusters, and code holds the cap.
 */
async function mergeFresh(
	fine: Workstream[],
	summaries: Map<string, SessionSummary>,
	board: Pick<Board, "items" | "projects">,
	run: RunModel,
): Promise<Workstream[]> {
	const total = fine.reduce((n, w) => n + w.sessions.length, 0) || 1;
	const parent = fine.map((_, i) => i);
	const size = fine.map((w) => w.sessions.length);
	const find = (i: number): number =>
		parent[i] === i ? i : (parent[i] = find(parent[i]!));
	const join = (a: number, b: number) => {
		const [x, y] = [find(a), find(b)];
		// No cluster may swallow a fifth of the history by evidence alone.
		if (x === y || (size[x]! + size[y]!) / total > 0.2) return;
		parent[y] = x;
		size[x]! += size[y]!;
	};
	for (const w of fine) linkWorkstream(w, board);
	// Same evidenced project.
	const byProject = new Map<string, number>();
	fine.forEach((w, i) => {
		if (!w.project) return;
		const prior = byProject.get(w.project.id);
		if (prior === undefined) byProject.set(w.project.id, i);
		else join(prior, i);
	});
	// A Work Item touched in two threads, unless it is a hub most threads touch.
	const holders = new Map<string, Set<number>>();
	fine.forEach((w, i) => {
		for (const f of w.sessions)
			for (const id of Object.keys(f.workItems))
				if (board.items.has(id))
					holders.set(id, (holders.get(id) ?? new Set()).add(i));
	});
	for (const set of holders.values())
		if (set.size >= 2 && set.size <= 3) {
			const [first, ...rest] = [...set];
			for (const i of rest) join(first!, i);
		}
	// A repository of its own: one that is not most of the history.
	const repoCounts = countMap(
		fine.flatMap((w) => w.sessions.map((f) => f.repository ?? "")),
	);
	const own = (w: Workstream) => {
		const [repo, n] =
			countMap(w.sessions.map((f) => f.repository ?? ""))[0] ?? [];
		const everywhere = repoCounts.find(([r]) => r === repo)?.[1] ?? 0;
		return repo && n! / w.sessions.length >= 0.6 && everywhere / total < 0.5
			? repo
			: null;
	};
	const byRepo = new Map<string, number>();
	fine.forEach((w, i) => {
		const repo = own(w);
		if (!repo) return;
		const prior = byRepo.get(repo);
		if (prior === undefined) byRepo.set(repo, i);
		else join(prior, i);
	});
	const clusters = new Map<number, Workstream[]>();
	fine.forEach((w, i) => {
		const root = find(i);
		clusters.set(root, [...(clusters.get(root) ?? []), w]);
	});
	const list = [...clusters.values()].sort(
		(a, b) =>
			weigh(
				b.flatMap((w) => w.sessions),
				summaries,
			).weight -
			weigh(
				a.flatMap((w) => w.sessions),
				summaries,
			).weight,
	);
	const lines = list.map((members, i) => {
		const sessions = members.flatMap((w) => w.sessions);
		const { days } = weigh(sessions, summaries);
		const last =
			sessions
				.map((f) => f.to)
				.sort()
				.at(-1) ?? "";
		const project = members.find((w) => w.project)?.project;
		const repo = countMap(sessions.map((f) => f.repository ?? "-"))[0]?.[0];
		return `${i + 1}. ${members.map((w) => w.name).join("; ")} | ${days} days | last ${day(last)} | ${repo} | ${project ? `${project.key} ${project.name}` : "no project"}`;
	});
	let parsed: unknown = null;
	try {
		parsed = parseJson(await run(MERGE_PROMPT + lines.join("\n")), "[");
	} catch {
		parsed = null;
	}
	const used = new Set<number>();
	const merged: Workstream[] = [];
	const build = (name: string, description: string, members: Workstream[]) =>
		workstream(
			name,
			description,
			members.flatMap((w) => w.parts),
			summaries,
		);
	if (Array.isArray(parsed))
		for (const raw of parsed) {
			const picked: number[] = [
				...new Set<number>(
					(Array.isArray(raw?.clusters) ? raw.clusters : []).map(Number),
				),
			].filter((n) => list[n - 1] && !used.has(n));
			if (!picked.length) continue;
			const members = picked.flatMap((n) => list[n - 1]!);
			// A merge that swallows most of the history says nothing; keep its clusters apart.
			const size = members.reduce((n, w) => n + w.sessions.length, 0);
			if (picked.length > 1 && total >= 30 && size / total > 0.35) continue;
			for (const n of picked) used.add(n);
			merged.push(
				build(
					one(String(raw.name ?? ""), 60) || members[0]!.name,
					one(String(raw.description ?? ""), 240),
					members,
				),
			);
		}
	// What the model left out stays a workstream of its own, named after its heaviest thread.
	list.forEach((members, i) => {
		if (used.has(i + 1)) return;
		const lead = [...members].sort((a, b) => b.weight - a.weight)[0]!;
		merged.push(build(lead.name, lead.description, members));
	});
	merged.sort((a, b) => b.weight - a.weight);
	if (merged.length > MAX_WORKSTREAMS) {
		const tail = merged.splice(MAX_WORKSTREAMS - 1);
		merged.push(
			workstream(
				"Other work",
				"Smaller threads that fit no main workstream.",
				tail.flatMap((w) => w.parts),
				summaries,
			),
		);
	}
	for (const w of merged) linkWorkstream(w, board);
	return merged;
}
