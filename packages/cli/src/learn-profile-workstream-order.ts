import type { SessionFacts } from "./learn-facts";
import { day, sha, type SessionSummary } from "./learn-profile-digest";
import type {
	Workstream,
	WorkstreamIdentity,
} from "./learn-profile-workstream-types";

export const workstreamOrder = (a: Workstream, b: Workstream) =>
	(a.order ?? Infinity) - (b.order ?? Infinity) || b.weight - a.weight;

export function stabilizeWorkstreams(
	workstreams: Workstream[],
	prior: Record<string, WorkstreamIdentity> = {},
): { workstreams: Workstream[]; registry: Record<string, WorkstreamIdentity> } {
	const evidence = workstreams.map((w) => {
		const repositories = new Map<string, number>();
		for (const f of w.sessions)
			if (f.repository)
				repositories.set(
					f.repository,
					(repositories.get(f.repository) ?? 0) + 1,
				);
		return {
			project: w.project?.id,
			repository: [...repositories].sort(
				(a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
			)[0]?.[0],
			items: [...new Set(w.items.map((item) => item.id))].sort(),
			sessions: [...new Set(w.sessions.map((f) => f.key))].sort(),
		};
	});
	const overlap = (a: string[], b: string[]) => {
		const other = new Set(b);
		return a.filter((key) => other.has(key)).length / (a.length || 1);
	};
	const candidates = evidence
		.flatMap((e, index) =>
			Object.entries(prior).flatMap(([key, old]) => {
				if (e.project && old.project && e.project !== old.project) return [];
				const sessions = overlap(e.sessions, old.sessions);
				const items = overlap(e.items, old.items);
				const project = Boolean(e.project && e.project === old.project);
				const repository = Boolean(
					e.repository && e.repository === old.repository,
				);
				const sharedRepo =
					repository &&
					(evidence.filter((other) => other.repository === e.repository)
						.length > 1 ||
						Object.values(prior).filter(
							(other) => other.repository === e.repository,
						).length > 1);
				if (!project && !items && sessions < 0.5 && (!repository || sharedRepo))
					return [];
				return [{ index, key, project, sessions, items, repository }];
			}),
		)
		.sort(
			(a, b) =>
				Number(b.project) - Number(a.project) ||
				b.sessions - a.sessions ||
				b.items - a.items ||
				Number(b.repository) - Number(a.repository) ||
				prior[a.key]!.order - prior[b.key]!.order ||
				a.index - b.index,
		);
	const matches = new Map<number, string>();
	const used = new Set<string>();
	for (const match of candidates) {
		if (matches.has(match.index) || used.has(match.key)) continue;
		matches.set(match.index, match.key);
		used.add(match.key);
	}
	let nextOrder = Math.max(-1, ...Object.values(prior).map((e) => e.order)) + 1;
	const registry = { ...prior };
	const result = workstreams
		.map((w, index) => ({ w, index }))
		.sort((a, b) => b.w.weight - a.w.weight || a.index - b.index)
		.map(({ w, index }) => {
			const e = evidence[index]!;
			let key = matches.get(index);
			const old = key ? prior[key] : undefined;
			if (!key) {
				const seed = e.project
					? `project:${e.project}`
					: e.repository
						? `repository:${e.repository}`
						: e.items.length
							? `items:${e.items.join("|")}`
							: `sessions:${[...e.sessions].sort().join("|")}`;
				key = `ws:${sha(seed)}`;
				let collision = 0;
				while (registry[key] || used.has(key))
					key = `ws:${sha(`${seed}:${[...e.sessions].sort().join("|")}:${++collision}`)}`;
			}
			used.add(key);
			const stable = {
				...w,
				key,
				name: old?.name ?? w.name,
				description: w.description || old?.description || "",
				order: old?.order ?? nextOrder++,
			};
			registry[key] = {
				...e,
				name: stable.name,
				description: stable.description,
				sessions: e.sessions,
				order: stable.order,
			};
			return stable;
		});
	// A session belongs to the workstream it is in now, not to an earlier one.
	const current = new Set(result.flatMap((w) => w.sessions.map((f) => f.key)));
	const kept = new Set(result.map((w) => w.key));
	for (const [key, entry] of Object.entries(registry))
		if (!kept.has(key))
			registry[key] = {
				...entry,
				sessions: entry.sessions.filter((k) => !current.has(k)),
			};
	return { workstreams: result.sort(workstreamOrder), registry };
}

const shippedBy = (f: SessionFacts, s: SessionSummary | undefined) =>
	s?.status === "done" || f.commits.length > 0 || f.pushes > 0;

/** Weight a body of work by the days it was worked on and what it shipped. */
export function weigh(
	sessions: SessionFacts[],
	summaries: Map<string, SessionSummary>,
): { days: number; shipped: number; weight: number } {
	const days = new Set(sessions.map((f) => day(f.to))).size;
	const shipped = sessions.filter((f) =>
		shippedBy(f, summaries.get(f.key)),
	).length;
	// A session's message count never enters: a busy day weighs one day.
	return { days, shipped, weight: days * 2 + Math.min(shipped, days * 2) };
}
