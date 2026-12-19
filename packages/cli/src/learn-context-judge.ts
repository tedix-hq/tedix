import type { RunModel } from "./learn-analyze-models";
import type { BoardMatches, ProjectMatch } from "./learn-context-board";
import {
	type Candidate,
	inPool,
	type Json,
	parseArray,
	type Proposal,
} from "./learn-context-candidates";
import { secondLook } from "./learn-context-confirm";
import { type Choice, decide } from "./learn-context-decision";
import { placeByProjects, proposeEpics } from "./learn-context-placement";
import { JUDGE_PROMPT } from "./learn-context-prompts";

const JUDGE_CHUNK = 10;

export async function judge(
	candidates: Candidate[],
	board: BoardMatches,
	runModel: RunModel | null,
	projectKeys: Map<string, string>,
): Promise<Proposal[]> {
	for (const match of Object.values(board.matches))
		for (const p of match.p) projectKeys.set(p[0], p[1]);
	const empty = { w: [], p: [] };
	if (!runModel)
		return proposeEpics(
			candidates,
			placeByProjects(
				candidates,
				candidates.map((c) =>
					decide(c, board.matches[c.key] ?? empty, projectKeys),
				),
			),
		);
	const catalog = board.projects ?? [];
	for (const p of catalog) projectKeys.set(p[0], p[1]);
	const catalogText = catalog.length
		? `Projects:\n${catalog
				.map(
					(p, j) =>
						`P${j + 1} ${p[1]}: ${p[2]}${p[3] && p[3] !== p[2] ? `. ${p[3]}` : ""}`,
				)
				.join("\n")}\n\nCandidates:\n`
		: "";
	const picks = new Map<string, Choice>();
	const chunks: Candidate[][] = [];
	for (let i = 0; i < candidates.length; i += JUDGE_CHUNK)
		chunks.push(candidates.slice(i, i + JUDGE_CHUNK));
	// Two independent votes: an item either vote calls covering is covering
	// until the second look below says otherwise.
	await inPool([...chunks, ...chunks], 4, async (chunk) => {
		const prompt =
			JUDGE_PROMPT +
			catalogText +
			chunk
				.map((c, i) => {
					const m = board.matches[c.key] ?? empty;
					return [
						`${i + 1}. ${c.title}${c.context ? ` (sessions: ${c.context.slice(0, 200)})` : ""}${c.ask ? ` (first ask: ${c.ask})` : ""}`,
						...m.w.map(
							(w, j) =>
								`   W${j + 1} [${w[3]}${w[2] ? `, ${projectKeys.get(w[2]) ?? "project"}` : ""}] ${w[1].slice(0, 160)}`,
						),
						...(catalog.length
							? []
							: m.p.map(
									(p, j) => `   P${j + 1} ${p[1]}: ${p[2].slice(0, 120)}`,
								)),
					].join("\n");
				})
				.join("\n");
		let raw: string;
		try {
			raw = await runModel(prompt);
		} catch {
			return;
		}
		for (const entry of parseArray(raw) as Json[]) {
			const c = Number.isInteger(entry?.c) ? chunk[entry.c - 1] : undefined;
			if (!c) continue;
			const m = board.matches[c.key] ?? empty;
			const ref = <T>(value: unknown, prefix: string, list: T[]) => {
				const n = new RegExp(`^${prefix}(\\d+)$`).exec(
					String(value ?? "").trim(),
				);
				return n ? list[Number(n[1]) - 1] : undefined;
			};
			const placed = ref(entry.project, "P", catalog);
			const project: ProjectMatch | undefined = catalog.length
				? placed && [placed[0], placed[1], placed[2], 1]
				: ref(entry.project, "P", m.p);
			const same = ref(entry.same, "W", m.w);
			const prior = picks.get(c.key);
			picks.set(c.key, {
				same: prior?.same ?? same,
				agreed: Boolean(prior?.same && same && prior.same[0] === same[0]),
				parent: prior?.parent ?? ref(entry.parent, "W", m.w),
				project: prior?.project ?? project,
			});
		}
	});
	// Confirm each match and each new task on its own first, so an epic only
	// ever holds tasks that passed the same duplicate check as a single
	// proposal. A candidate the model did not answer falls back to the
	// thresholds.
	const first = candidates.map((c) =>
		decide(c, board.matches[c.key] ?? empty, projectKeys, picks.get(c.key)),
	);
	await secondLook(candidates, first, picks, board, runModel);
	return proposeEpics(
		candidates,
		placeByProjects(
			candidates,
			candidates.map((c) =>
				decide(c, board.matches[c.key] ?? empty, projectKeys, picks.get(c.key)),
			),
		),
	);
}
