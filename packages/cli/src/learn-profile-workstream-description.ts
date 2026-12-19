import type { SessionFacts } from "./learn-facts";
import type { RunModel } from "./learn-analyze-models";
import { day, one, type SessionSummary, strings } from "./learn-profile-digest";
import { parseJson, pool } from "./learn-profile-model";
import type {
	Workstream,
	WorkstreamPart,
} from "./learn-profile-workstream-types";

const STATE_PROMPT = `Each numbered block below is one workstream of one person: its threads (P1, P2...), then its sessions newest first, one per day worked (date, thread, goal, outcome, status, open loops), and the Work Items on their team's board that its sessions touched. Today is TODAY.
For each workstream say where it stands now. Return ONLY JSON, no prose:
[{"w":<number>,"status":"active|paused|done","state":"<two sentences: what was built or decided, for whom, and what is stuck; concrete>","next":"<the single most useful next step, at most 20 words; empty when done>","openLoops":["<unfinished item still open, at most 15 words; at most 4>"],"parts":[{"p":<number>,"line":"<one line, at most 18 words: where this thread stands>"}]}]
"done" when its latest sessions finished it and nothing is left; "paused" when untouched for over a week with work left; otherwise "active". Drop open loops a later session closed. Do not invent.

`;

/**
 * Sample one session per day before using any repeat days. Prefer each
 * thread's newest session, even when its day is already represented.
 */
function spread(
	sessions: SessionFacts[],
	parts: WorkstreamPart[],
	limit: number,
): SessionFacts[] {
	const seen = new Set<string>();
	const threadHeads = new Set<SessionFacts>();
	const first: SessionFacts[] = [];
	const rest: SessionFacts[] = [];
	const sample = (f: SessionFacts) => {
		const d = day(f.to);
		if (seen.has(d)) rest.push(f);
		else {
			seen.add(d);
			first.push(f);
		}
	};
	for (const part of parts) {
		const f = part.sessions[0];
		if (!f || threadHeads.has(f)) continue;
		threadHeads.add(f);
		sample(f);
	}
	for (const f of sessions) {
		if (!threadHeads.has(f)) sample(f);
	}
	return [...first, ...rest].slice(0, limit);
}

export async function describeWorkstreams(
	workstreams: Workstream[],
	summaries: Map<string, SessionSummary>,
	run: RunModel,
	today: string,
) {
	const batches: Workstream[][] = [];
	for (let i = 0; i < workstreams.length; i += 3)
		batches.push(workstreams.slice(i, i + 3));
	await pool(batches, 4, async (batch) => {
		const blocks = batch.map((w, i) => {
			const lines = [`W${i + 1}. ${w.name}: ${w.description}`];
			const parts = w.parts.slice(0, 8);
			parts.forEach((part, j) =>
				lines.push(
					`P${j + 1}. ${part.name} (${part.sessions.length} sessions, last ${day(part.sessions[0]?.to ?? "")})`,
				),
			);
			const partOf = (f: SessionFacts) =>
				parts.findIndex((part) => part.sessions.includes(f));
			const sample = spread(w.sessions, parts, 18).sort((a, b) =>
				a.to < b.to ? 1 : -1,
			);
			for (const f of sample) {
				const s = summaries.get(f.key);
				if (!s) continue;
				const p = partOf(f);
				lines.push(
					`- ${day(f.to)}${p >= 0 ? ` P${p + 1}` : ""} ${s.goal} -> ${s.outcome} [${s.status}]${s.openLoops.length ? ` open: ${s.openLoops.join("; ")}` : ""}`,
				);
			}
			for (const item of w.items.slice(0, 6))
				lines.push(`- board: ${item.title} (${item.disposition})`);
			return lines.join("\n");
		});
		let parsed: unknown = null;
		try {
			parsed = parseJson(
				await run(STATE_PROMPT.replace("TODAY", today) + blocks.join("\n\n")),
				"[",
			);
		} catch {
			parsed = null;
		}
		if (!Array.isArray(parsed)) return;
		for (const raw of parsed) {
			const w = batch[Number(String(raw?.w).replace(/^W/i, "")) - 1];
			if (!w) continue;
			w.status =
				raw.status === "done" || raw.status === "paused"
					? raw.status
					: "active";
			w.state = one(String(raw.state ?? ""), 400);
			w.next = one(String(raw.next ?? ""), 200);
			w.openLoops = strings(raw.openLoops, 4, 160);
			if (Array.isArray(raw.parts))
				for (const p of raw.parts) {
					const part = w.parts[Number(String(p?.p).replace(/^P/i, "")) - 1];
					if (part) part.line = one(String(p?.line ?? ""), 200);
				}
		}
	});
}
