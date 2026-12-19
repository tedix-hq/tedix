import {
	type Candidate,
	EPIC_MIN_TASKS,
	type Proposal,
	THRESHOLDS,
} from "./learn-context-candidates";

/**
 * An unplaced task whose sessions mostly belong to a project the board knows
 * ("Acme client work" → ACME) goes under that project.
 */
export function placeByProjects(
	candidates: Candidate[],
	proposals: Proposal[],
): Proposal[] {
	const projectOf = new Map<string, Proposal>();
	proposals.forEach((p, i) => {
		if (candidates[i]!.kind !== "task" && p.action === "tracked" && p.projectId)
			for (const id of candidates[i]!.sessions) projectOf.set(id, p);
	});
	return proposals.map((p, i) => {
		const c = candidates[i]!;
		if (
			p.action !== "unplaced" ||
			c.kind !== "task" ||
			c.confidence < THRESHOLDS.propose ||
			c.done
		)
			return p;
		const counts = new Map<Proposal, number>();
		for (const id of c.sessions) {
			const project = projectOf.get(id);
			if (project) counts.set(project, (counts.get(project) ?? 0) + 1);
		}
		const [project, n] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
		if (!project || !n || n * 2 < c.sessions.length) return p;
		return {
			...p,
			action: "create",
			projectId: project.projectId,
			projectKey: project.projectKey,
			reason:
				"nothing on the board covers it; its sessions belong to this project",
		};
	});
}

const EPIC_MAX_TASKS = 25;

/**
 * Could become part of an epic: a project or goal no existing item covers,
 * or a confident, unfinished task that no project fits.
 */
export function mayJoinEpic(c: Candidate, p: Proposal): boolean {
	if (c.kind !== "task")
		return !p.workId && (p.action === "unplaced" || p.action === "tracked");
	return (
		p.action === "unplaced" &&
		!p.projectId &&
		c.confidence >= THRESHOLDS.propose &&
		!c.done
	);
}

/**
 * A project or goal from the sessions that the board has no item for, with
 * at least {@link EPIC_MIN_TASKS} of its own tasks (most of each task's
 * sessions are its sessions) that would otherwise go up one by one or not at
 * all, becomes ONE epic proposal with those tasks under it: in its project
 * when it has one, else unfiled. Every task already passed the duplicate
 * checks a single proposal does.
 */
export function proposeEpics(
	candidates: Candidate[],
	proposals: Proposal[],
): Proposal[] {
	const out = [...proposals];
	const taken = new Set<number>();
	const heads = candidates
		.map((_, i) => i)
		.filter((i) => {
			const c = candidates[i]!;
			return (
				c.kind !== "task" &&
				mayJoinEpic(c, out[i]!) &&
				c.confidence >= THRESHOLDS.propose &&
				!c.done
			);
		})
		.sort(
			(a, b) => candidates[b]!.sessions.length - candidates[a]!.sessions.length,
		);
	for (const h of heads) {
		const head = out[h]!;
		const own = new Set(candidates[h]!.sessions);
		const members = candidates
			.map((_, i) => i)
			.filter((i) => {
				const c = candidates[i]!;
				const p = out[i]!;
				if (i === h || taken.has(i) || c.kind !== "task") return false;
				// A task of a body of work the board lacks belongs with it, even
				// when a word it shares with some board project placed it there:
				// its sessions say where it belongs.
				const fits =
					mayJoinEpic(c, p) || (p.action === "create" && !p.parentId);
				return (
					fits &&
					c.sessions.filter((id) => own.has(id)).length * 2 >= c.sessions.length
				);
			})
			.slice(0, EPIC_MAX_TASKS);
		if (members.length < EPIC_MIN_TASKS) continue;
		// Unplaced, the epic goes where most of its tasks were placed, if
		// anywhere; its tasks go where the epic goes.
		let place = head.projectId
			? { projectId: head.projectId, projectKey: head.projectKey }
			: undefined;
		if (!place) {
			const counts = new Map<string, number>();
			for (const i of members) {
				const id = out[i]!.projectId;
				if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
			}
			const [id, n] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [];
			const owner = members.find((i) => out[i]!.projectId === id);
			if (id && n && n * 2 > members.length && owner !== undefined)
				place = { projectId: id, projectKey: out[owner]!.projectKey };
		}
		taken.add(h);
		for (const i of members) {
			taken.add(i);
			const { projectId: _id, projectKey: _key, ...task } = out[i]!;
			out[i] = { ...task, ...place, action: "nested", epicKey: head.key };
		}
		const { projectId: _id, projectKey: _key, ...epic } = head;
		out[h] = {
			...epic,
			...place,
			action: "create",
			children: members.map((i) => out[i]!),
			reason: place
				? `${members.length} tasks in this project and no epic on the board for them`
				: `${members.length} related tasks and no project on the board fits them`,
		};
	}
	return out;
}
