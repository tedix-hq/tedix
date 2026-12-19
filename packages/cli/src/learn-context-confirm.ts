import type { RunModel } from "./learn-analyze-models";
import type { BoardMatches } from "./learn-context-board";
import {
	type Candidate,
	inPool,
	type Proposal,
	THRESHOLDS,
} from "./learn-context-candidates";
import { type Choice, OPEN } from "./learn-context-decision";
import { mayJoinEpic } from "./learn-context-placement";
import { CONFIRM_PROMPT } from "./learn-context-prompts";

/** Second looks per run, the closest first, so the cost stays bounded. */
const SECOND_LOOKS = 24;

/**
 * One focused question per candidate whose fate rests on a close call: a new
 * task with a close item on the board (a batch of ten misses matches one pair
 * at a time does not), and a covering match only the batch saw (a broad item
 * such as "reconcile January to September" is not the September payout
 * task). The answer updates the candidate's pick: the same item, a broader
 * open item to go under, or nothing. A match both batch votes agreed on
 * stands unless the item turns out broader.
 */
export async function secondLook(
	candidates: Candidate[],
	proposals: Proposal[],
	picks: Map<string, Choice>,
	board: BoardMatches,
	runModel: RunModel,
): Promise<void> {
	const doubtful = proposals
		.map((p, i) => {
			const c = candidates[i]!;
			const best = board.matches[c.key]?.w[0]?.[5] ?? 0;
			const same = picks.get(c.key)?.same;
			// A match only the batch saw, or only the words saw.
			const unsure =
				p.action === "tracked" &&
				Boolean(p.workId) &&
				(same ? same[5] < THRESHOLDS.same : best < THRESHOLDS.clear);
			const open =
				(p.action === "create" || mayJoinEpic(c, p)) &&
				(best >= THRESHOLDS.confirm || Boolean(picks.get(c.key)?.parent));
			return { i, c, best, unsure, open };
		})
		.filter((d) => d.unsure || d.open)
		.sort((a, b) => b.best - a.best)
		.slice(0, SECOND_LOOKS);
	await inPool(doubtful, 4, async ({ c, unsure }) => {
		const pick = picks.get(c.key) ?? {};
		const options = (board.matches[c.key]?.w ?? []).slice(0, 3);
		if (pick.same && !options.some((w) => w[0] === pick.same![0]))
			options.push(pick.same);
		if (pick.parent && !options.some((w) => w[0] === pick.parent![0]))
			options.push(pick.parent);
		const prompt = `${CONFIRM_PROMPT}Work: ${c.title}${c.context ? `\nIts sessions: ${c.context.slice(0, 300)}` : ""}${c.ask ? `\nFirst ask: ${c.ask}` : ""}\n\nExisting items:\n${options
			.map((w, j) => `${j + 1}. [${w[3]}] ${w[1]}`)
			.join("\n")}`;
		let raw: string;
		try {
			raw = await runModel(prompt);
		} catch {
			return;
		}
		// Only a bare answer counts; anything else changes nothing.
		const answer = /^[`*"\s]*(B)?\s*(\d+)[`*".\s]*$/i.exec(raw);
		if (!answer) return;
		const n = Number(answer[2]);
		if (n > options.length || (answer[1] && n === 0)) return;
		const same = !answer[1] ? options[n - 1] : undefined;
		const wider = answer[1] ? options[n - 1] : undefined;
		const next: Choice = { ...pick };
		if (same) {
			next.same = same;
			next.second = true;
		} else if (wider) {
			// Finished broad work includes this; open broad work is its parent.
			const agreed = unsure && pick.agreed && c.kind === "task";
			if (OPEN.has(wider[3]) && !agreed) {
				if (unsure) {
					next.same = undefined;
					next.rejected = true;
				}
				next.parent ??= wider;
			}
		} else if (unsure && (!pick.agreed || c.kind !== "task")) {
			next.same = undefined;
			next.rejected = true;
		}
		picks.set(c.key, next);
	});
}
