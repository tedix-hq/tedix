import type { SessionFacts } from "./learn-facts";
import { countMap, day, top } from "./learn-profile-digest";

/** The last seven UTC dates, using only recorded session activity. */
export function weekSummary(
	sessions: SessionFacts[],
	today: string,
): { text: string; sources: string[] } {
	const end = Date.parse(`${today}T00:00:00Z`) + 86_400_000;
	const start = end - 7 * 86_400_000;
	const recent = new Map<string, SessionFacts>();
	for (const f of sessions) {
		const time = Date.parse(f.to);
		if (time >= start && time < end) {
			const old = recent.get(f.key);
			if (!old || f.to > old.to) recent.set(f.key, f);
		}
	}
	if (!recent.size) return { text: "", sources: [] };
	const from = new Date(start).toISOString().slice(0, 10);
	return {
		text: `From ${from} through ${today}, ${recent.size} recorded agent session${recent.size === 1 ? " had its" : "s had their"} latest activity in this period.`,
		sources: [...recent.values()]
			.sort((a, b) => a.key.localeCompare(b.key))
			.map(
				(f) =>
					`${f.harness} session ${f.sessionId} on ${day(f.to)} (resume: ${f.harness === "codex" ? "codex resume" : "claude --resume"} ${f.sessionId})`,
			),
	};
}

/** Usage that says how someone works, from facts alone. */
export function usageStats(sessions: SessionFacts[]) {
	const sum = (pick: (f: SessionFacts) => Record<string, number>) => {
		const out: Record<string, number> = {};
		for (const f of sessions)
			for (const [k, v] of Object.entries(pick(f))) out[k] = (out[k] ?? 0) + v;
		return out;
	};
	const hours = new Array(24).fill(0);
	for (const f of sessions) for (const h of f.hours) hours[h]++;
	const errors = new Map<string, { n: number; sessions: Set<string> }>();
	for (const f of sessions)
		for (const e of f.errors) {
			const key = `${e.head}: ${e.error}`;
			const entry = errors.get(key) ?? { n: 0, sessions: new Set() };
			entry.n++;
			entry.sessions.add(f.key);
			errors.set(key, entry);
		}
	return {
		sessions: sessions.length,
		byHarness: countMap(sessions.map((f) => f.harness)),
		byKind: countMap(sessions.map((f) => f.kind)),
		subagents: sessions.reduce((n, f) => n + f.subagents, 0),
		asks: sessions.reduce((n, f) => n + f.askCount, 0),
		toolCalls: sessions.reduce((n, f) => n + f.toolCalls, 0),
		activeHours: Math.round(
			sessions.reduce((n, f) => n + f.activeMinutes, 0) / 60,
		),
		commits: sessions.reduce((n, f) => n + f.commits.length, 0),
		filesWritten: sessions.reduce((n, f) => n + f.filesWritten.length, 0),
		workItems: new Set(sessions.flatMap((f) => Object.keys(f.workItems))).size,
		outputs: new Set(sessions.flatMap((f) => f.outputs)).size,
		artifacts: sessions.reduce((n, f) => n + f.artifacts.length, 0),
		repositories: countMap(sessions.map((f) => f.repository ?? "(none)")).slice(
			0,
			8,
		),
		tools: top(
			sum((f) => f.tools),
			12,
		),
		mcp: top(
			sum((f) => f.mcp),
			20,
		),
		skills: top(
			sum((f) => f.skills),
			12,
		),
		commands: top(
			sum((f) => f.commands),
			25,
		),
		cliWorkspaces: countMap(sessions.flatMap((f) => f.cliWorkspaces)).slice(
			0,
			8,
		),
		domains: countMap(
			sessions.flatMap((f) => [
				...new Set(
					f.urls.map((u) => u.replace(/^https?:\/\/([^/]+).*$/, "$1")),
				),
			]),
		).slice(0, 12),
		hours,
		friction: [...errors]
			.filter(([, e]) => e.sessions.size >= 2)
			.sort((a, b) => b[1].n - a[1].n)
			.slice(0, 10)
			.map(([k, e]) => `${k} (${e.n}× in ${e.sessions.size} sessions)`),
		from:
			sessions
				.map((f) => f.from)
				.filter(Boolean)
				.sort()[0] ?? "",
		to:
			sessions
				.map((f) => f.to)
				.filter(Boolean)
				.sort()
				.at(-1) ?? "",
	};
}
