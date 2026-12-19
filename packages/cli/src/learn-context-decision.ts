import type { ProjectMatch, WorkMatch } from "./learn-context-board";
import {
	type Candidate,
	type Proposal,
	THRESHOLDS,
} from "./learn-context-candidates";

export const OPEN = new Set(["proposed", "accepted"]);

/** What the model chose for one candidate. */
export interface Choice {
	same?: WorkMatch;
	/** Both votes named the same covering item. */
	agreed?: boolean;
	/** The covering item came from the focused second look. */
	second?: boolean;
	/** The second look found no item the same, whatever the words say. */
	rejected?: boolean;
	parent?: WorkMatch;
	project?: ProjectMatch;
}

export function decide(
	candidate: Candidate,
	match: { w: WorkMatch[]; p: ProjectMatch[] },
	projectKeys: Map<string, string>,
	pick?: Choice,
): Proposal {
	const base = {
		key: candidate.key,
		kind: candidate.kind,
		title: candidate.title,
		confidence: candidate.confidence,
		sessions: candidate.sessions.length,
		from: candidate.from.slice(0, 10),
		to: candidate.to.slice(0, 10),
	};
	const nearestWork = match.w[0];
	const nearest = nearestWork
		? { id: nearestWork[0], title: nearestWork[1], score: nearestWork[5] }
		: undefined;
	// Either the model or a clear score is enough to call it covered: a missed
	// match costs a duplicate on a shared board, a false one only a proposal.
	const same =
		pick?.same ??
		(nearestWork && nearestWork[5] >= THRESHOLDS.same && !pick?.rejected
			? nearestWork
			: undefined);
	if (same)
		return {
			...base,
			action: "tracked",
			workId: same[0],
			workTitle: same[1],
			workDisposition: same[3],
			...(same[2]
				? { projectId: same[2], projectKey: projectKeys.get(same[2]) }
				: {}),
			reason: pick?.second
				? "the model matched an existing item on a second look"
				: pick?.same
					? "the model matched an existing item"
					: `similarity ${same[5]}`,
		};
	const parent =
		pick?.parent && OPEN.has(pick.parent[3]) ? pick.parent : undefined;
	let projectId = pick?.project?.[0] ?? parent?.[2] ?? undefined;
	if (!pick) {
		const workWithProject = match.w.find(
			(w) => w[2] && w[5] >= THRESHOLDS.workProject,
		);
		const project = match.p[0];
		projectId =
			workWithProject?.[2] ??
			(project && project[3] >= THRESHOLDS.project ? project[0] : undefined);
	}
	// A project or a standing goal is context for the board (its project or
	// epic), never a new Work Item of its own.
	if (candidate.kind === "project" || candidate.kind === "goal") {
		const id = pick?.project?.[0] ?? projectId;
		return id
			? {
					...base,
					action: "tracked",
					projectId: id,
					projectKey: projectKeys.get(id),
					reason: "an existing project",
				}
			: {
					...base,
					action: "unplaced",
					...(nearest ? { nearest } : {}),
					reason: "no project on the board fits",
				};
	}
	if (!projectId)
		return {
			...base,
			action: "unplaced",
			...(nearest ? { nearest } : {}),
			reason: "no project on the board fits",
		};
	if (candidate.confidence < THRESHOLDS.propose || candidate.done)
		return {
			...base,
			action: "unplaced",
			projectId,
			projectKey: projectKeys.get(projectId),
			...(nearest ? { nearest } : {}),
			reason: candidate.done
				? "finished in the sessions, not on the board"
				: "too uncertain to propose",
		};
	return {
		...base,
		action: "create",
		projectId,
		projectKey: projectKeys.get(projectId),
		...(parent ? { parentId: parent[0], parentTitle: parent[1] } : {}),
		...(nearest ? { nearest } : {}),
		reason: "nothing on the board covers it yet",
	};
}
