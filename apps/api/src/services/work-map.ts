import type {
	WorkMap,
	WorkMapActor,
	WorkMapEpic,
	WorkMapItem,
	WorkMapNotMoving,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import { runnerProblemDetail } from "@tedix/api-contract/utils/runner-problem";
import { WORK_CREDIT_STOP_REASON } from "@tedix/api-contract/utils/work-credit-stop";
import { workExecutorAgents } from "@tedix/api-contract/utils/work-executor-label";
import { workNotBefore } from "@tedix/db/queries/work-items/readiness-details";
import type { WorkMapSnapshot } from "@tedix/db/queries/work-items/map";
import { buildWorkMapLanes, iso, principal } from "./work-map-lanes";

const NOT_MOVING: ReadonlySet<WorkMapSignal["kind"]> = new Set([
	"held",
	"waiting_on_person",
	"waiting_on_agent",
	"waiting_for_approval",
	"blocked",
	"stalled",
]);

type Row = WorkMapSnapshot["items"][number];

function stalledReason(
	row: Row,
	up: ReadonlySet<string>,
	down: ReadonlySet<string>,
	language: "en" | "de" = "en",
): string {
	const { executor, attemptState } = row;
	if (row.executorType === "tedi" && executor !== "tedi")
		return language === "de"
			? `${row.tediName || "Der zuständige Tedi"} hat seit einiger Zeit keinen Fortschritt bei dieser Aufgabe gemeldet.`
			: `${row.tediName || "The assigned tedi"} has not reported recent progress on this task.`;
	if (
		attemptState &&
		["running", "waiting", "queued", "retrying"].includes(attemptState)
	)
		return language === "de"
			? "Ein Agent hat die Aufgabe begonnen, seitdem aber nichts mehr gemeldet."
			: "An agent started it but has not reported anything since.";
	if (
		executor &&
		executor !== "human" &&
		executor !== "tedi" &&
		!up.has(executor)
	) {
		const agents = workExecutorAgents(executor);
		if (language === "de") {
			const name = executor === "any-local" ? "lokale Agenten" : agents;
			return down.has(executor)
				? `Der Computer für ${name} ist offline. Kein Agent kann die Aufgabe übernehmen.`
				: `Kein Computer für ${name} ist online. Kein Agent kann die Aufgabe übernehmen.`;
		}
		return down.has(executor)
			? `The computer that runs ${agents} is offline, so no agent can pick it up.`
			: `No computer that runs ${agents} is online, so no agent picks it up.`;
	}
	if (row.lastComment)
		return language === "de"
			? `Kein Fortschritt seit der letzten Notiz: „${row.lastComment.slice(0, 240)}“`
			: `No progress since the last note: “${row.lastComment.slice(0, 240)}”`;
	if (row.lastEventType)
		return language === "de"
			? "Kein Fortschritt seit dem letzten Ereignis."
			: `No progress since its last event (${row.lastEventType.replaceAll("_", " ")}).`;
	return language === "de"
		? "Angenommen, aber nie begonnen."
		: "Accepted but never started.";
}

const HELD_COMMENT = /held|holds? /i;

export function buildWorkMap(
	snapshot: WorkMapSnapshot,
	p: {
		organizationId: string;
		now: number;
		stalledAfterHours: number;
		language?: "en" | "de";
		viewerTediId?: string;
	},
): WorkMap {
	const { now } = p;
	const de = p.language === "de";
	const nowIso = new Date(now).toISOString();
	// Withheld rows (a private review project) must not leak through a kept
	// row's parent reference either; detach them instead of dropping the row.
	const hidden = new Set(snapshot.excludedIds);
	const detached = (id: string | null) => (id && hidden.has(id) ? null : id);
	const live = new Map(snapshot.items.map((row) => [row.id, row]));
	const projects = new Map(snapshot.projects.map((row) => [row.id, row]));
	const titles = new Map<string, string>([
		...snapshot.epics.map((row) => [row.id, row.title] as const),
		...snapshot.items.map((row) => [row.id, row.title] as const),
	]);
	const lanes = buildWorkMapLanes(snapshot.heartbeats, now);
	const downExecutors = new Set(
		lanes
			.filter(
				(lane) =>
					lane.kind === "runner" &&
					(lane.state === "down" || lane.state === "unknown"),
			)
			.map((lane) => lane.executor),
	);
	const upExecutors = new Set(
		lanes
			.filter((lane) => lane.kind === "runner" && lane.state === "up")
			.map((lane) => lane.executor),
	);

	const ownerOf = (row: Row): WorkMapActor =>
		principal(row.ownerType, row.ownerId) ??
		principal(row.stewardType, row.stewardId) ??
		principal(
			"user",
			row.projectId ? projects.get(row.projectId)?.ownerUserId : null,
		) ?? { type: "unassigned" };

	const waiting = new Map<string, WorkMapSnapshot["interactions"]>();
	for (const row of snapshot.interactions)
		waiting.set(row.workItemId, [...(waiting.get(row.workItemId) ?? []), row]);
	const blockedBy = new Map<string, string[]>();
	const duplicates = new Map<string, string[]>();
	for (const edge of snapshot.relations) {
		if (!live.has(edge.fromId) || !live.has(edge.toId)) continue;
		if (edge.type === "blocks")
			blockedBy.set(edge.toId, [
				...(blockedBy.get(edge.toId) ?? []),
				edge.fromId,
			]);
		else {
			duplicates.set(edge.fromId, [
				...(duplicates.get(edge.fromId) ?? []),
				edge.toId,
			]);
			duplicates.set(edge.toId, [
				...(duplicates.get(edge.toId) ?? []),
				edge.fromId,
			]);
		}
	}
	const claimants = new Map<string, Set<string>>();
	for (const claim of snapshot.claims) {
		if (!live.has(claim.workItemId)) continue;
		claimants.set(
			claim.resourceKey,
			(claimants.get(claim.resourceKey) ?? new Set()).add(claim.workItemId),
		);
	}

	const stalledMs = p.stalledAfterHours * 3_600_000;
	const items: WorkMapItem[] = snapshot.items.map((row) => {
		const parentId = detached(row.parentId);
		const signals: WorkMapSignal[] = [];
		const owner = ownerOf(row);
		const lastAt =
			iso(row.lastEventAt) ?? iso(row.acceptedAt) ?? iso(row.createdAt);
		const quiet = lastAt ? now - Date.parse(lastAt) >= stalledMs : false;

		if (row.disposition === "accepted" && row.creditStopped)
			signals.push({
				kind: "stalled",
				creditStopped: true,
				reason: de
					? "Für diese Aufgabe reicht das verbleibende Tedix-Guthaben nicht aus."
					: WORK_CREDIT_STOP_REASON,
				since: lastAt,
				actor: owner,
			});

		for (const ask of waiting.get(row.id) ?? []) {
			if (!ask.targetType) continue;
			const canOpen =
				!p.viewerTediId ||
				(ask.targetType === "tedi" && ask.targetId === p.viewerTediId) ||
				(ask.creatorType === "tedi" && ask.creatorId === p.viewerTediId);
			signals.push({
				kind:
					ask.targetType === "user" ? "waiting_on_person" : "waiting_on_agent",
				reason: canOpen
					? de
						? `Die Antwort auf „${ask.subject.slice(0, 200)}“ steht noch aus.`
						: `Waiting for an answer to “${ask.subject.slice(0, 200)}”.`
					: de
						? "Eine Anfrage zur Aufgabe ist noch unbeantwortet."
						: "Waiting for an answer to a Work request.",
				since: iso(ask.createdAt),
				actor: principal(ask.targetType, ask.targetId) ?? owner,
				...(canOpen ? { interactionId: ask.id } : {}),
			});
		}
		const heldNote =
			row.laneState === "held" || row.laneState === "blocked"
				? ((row.lastComment && HELD_COMMENT.test(row.lastComment)
						? row.lastComment
						: null) ??
					(row.laneState === "blocked"
						? de
							? "Nach zwei Fehlschlägen in Folge wurde die Aufgabe gestoppt. Prüfe den letzten Lauf, behebe die Ursache und starte die Aufgabe erneut."
							: "It failed twice in a row and stopped. Check the latest run, fix the cause and start it again."
						: de
							? "Die zuständige Person hat die Aufgabe pausiert. Bis sie wieder freigegeben ist, startet sie kein Agent."
							: "Its owner paused it, so no agent will start it."))
				: row.lastComment &&
					  /^Dispatcher (admission|execution) held|Automatic execution held/.test(
							row.lastComment,
					  )
					? row.lastComment
					: null;
		if (heldNote)
			signals.push({
				kind: "held",
				reason:
					/^(?:Dispatcher (?:admission|execution) held|Automatic execution held)/.test(
						heldNote,
					)
						? runnerProblemDetail(heldNote, p.language)
						: heldNote,
				since: lastAt,
				actor: owner,
			});
		for (const blocker of blockedBy.get(row.id) ?? []) {
			const other = live.get(blocker)!;
			signals.push({
				kind: "blocked",
				reason: de
					? `Die Aufgabe „${other.title.slice(0, 200)}“ ist noch offen und muss zuerst abgeschlossen werden.`
					: `Blocked by “${other.title.slice(0, 200)}”, which is still open.`,
				since: lastAt,
				actor: ownerOf(other),
				relatedWorkItemId: blocker,
			});
		}
		if (row.disposition === "proposed" && quiet)
			signals.push({
				kind: "waiting_for_approval",
				reason: de
					? "Der Vorschlag wartet auf Freigabe. Gib ihn zum Starten frei oder brich ihn ab."
					: "Proposed and not yet approved: approve it to start, or cancel it.",
				since: iso(row.createdAt),
				actor: owner,
			});
		if (
			row.disposition === "accepted" &&
			quiet &&
			!signals.length &&
			!workNotBefore(row, nowIso)
		) {
			const reason = stalledReason(row, upExecutors, downExecutors, p.language);
			signals.push({ kind: "stalled", reason, since: lastAt, actor: owner });
		}
		for (const other of duplicates.get(row.id) ?? [])
			signals.push({
				kind: "conflict",
				reason: `Marked as a duplicate of “${(titles.get(other) ?? "another item").slice(0, 200)}”: keep one.`,
				since: null,
				actor: owner,
				relatedWorkItemId: other,
			});
		for (const [key, holders] of claimants) {
			if (!holders.has(row.id) || holders.size < 2) continue;
			const other = [...holders].find((id) => id !== row.id)!;
			signals.push({
				kind: "overlap",
				reason: `Both this and “${(titles.get(other) ?? "another item").slice(0, 200)}” hold ${key}.`,
				since: null,
				actor: owner,
				relatedWorkItemId: other,
			});
		}
		if (!row.projectId && !row.objectiveId && !row.workClass && !parentId)
			signals.push({
				kind: "orphan",
				reason: "No purpose: not in a project, objective or epic.",
				since: null,
				actor: owner,
			});
		return {
			id: row.id,
			title: row.title,
			disposition: row.disposition,
			priority: row.priority,
			parentId,
			projectId: row.projectId,
			objectiveId: row.objectiveId,
			executor: row.executor,
			attemptState: row.attemptState,
			lastEventAt: iso(row.lastEventAt),
			signals,
		};
	});

	const epics: WorkMapEpic[] = snapshot.epics.map((row) => {
		const byDisposition = row.childCounts;
		const completed = byDisposition.completed ?? 0;
		const cancelled = byDisposition.cancelled ?? 0;
		const total = Object.values(byDisposition).reduce((sum, n) => sum + n, 0);
		return {
			id: row.id,
			title: row.title,
			disposition: row.disposition,
			parentId: detached(row.parentId),
			projectId: row.projectId,
			objectiveId: row.objectiveId,
			progress: {
				total,
				completed,
				cancelled,
				open: total - completed - cancelled,
				percentDone:
					total - cancelled > 0 ? completed / (total - cancelled) : 0,
			},
		};
	});

	const notMoving: WorkMapNotMoving[] = items
		.flatMap((item) => {
			const signal = item.signals.find((s) => NOT_MOVING.has(s.kind));
			return signal
				? [
						{
							workItemId: item.id,
							title: item.title,
							kind: signal.kind,
							blocker: signal.reason,
							since: signal.since,
							actor: signal.actor,
							...(signal.interactionId
								? { interactionId: signal.interactionId }
								: {}),
						},
					]
				: [];
		})
		.sort(
			(a, b) =>
				(a.since ? Date.parse(a.since) : now) -
				(b.since ? Date.parse(b.since) : now),
		);

	return {
		organizationId: p.organizationId,
		readAt: new Date(now).toISOString(),
		stalledAfterHours: p.stalledAfterHours,
		truncated: snapshot.truncated,
		objectives: snapshot.objectives,
		projects: snapshot.projects.map(({ id, name, objectiveId }) => ({
			id,
			name,
			objectiveId,
		})),
		epics,
		items,
		lanes,
		notMoving,
	};
}
