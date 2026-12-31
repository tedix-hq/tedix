import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import type {
	WorkMap,
	WorkMapActor,
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import { workDate } from "@/lib/work-detail";
import { germanCopy } from "@/shared/os-copy-de";
import type { ProgressView } from "@/lib/work-home-search";
import { workExecutorLabel } from "@tedix/api-contract/utils/work-executor-label";
import {
	heldSummary,
	holdReason,
	notReadyReason,
	type QueuedCheck,
	scheduledStart,
} from "./work-wait-reasons";

export type InProgressGroup =
	| "working"
	| "waiting"
	| "ready"
	| "queued"
	| "stuck";

/** The groups each count above the Work tabs stands for. */
export const PROGRESS_VIEW_GROUPS: Record<
	ProgressView,
	readonly InProgressGroup[]
> = {
	running: ["working"],
	stuck: ["stuck"],
	waiting: ["waiting"],
	// Together, so the count holds while readiness is still being checked.
	"not-started": ["ready", "queued"],
};

export function progressViewRows(
	rows: readonly InProgressRow[],
	view: ProgressView,
): InProgressRow[] {
	return rows.filter((row) => PROGRESS_VIEW_GROUPS[view].includes(row.group));
}

/**
 * Why Work cannot start, from the readiness check runners make. Null means the
 * check could not be read; a missing entry, that it is still loading.
 */
export type QueuedReadiness = ReadonlyMap<string, QueuedCheck | null>;

export type InProgressRow = {
	id: string;
	title: string;
	projectName?: string;
	linkTitle?: string;
	group: InProgressGroup;
	/** One plain sentence: why it is in this group. */
	reason: string | null;
	/** Shorter than `reason` when that quotes a note, for the overview. */
	summary?: string;
	/** A recorded blocker or a readiness check that says it cannot start. */
	blocked?: boolean;
	creditStopped?: boolean;
	executor: string | null;
	since: string | null;
	actor: WorkMapActor | null;
	interactionId?: string;
	/** Its readiness check, not the map, says exactly why it waits. */
	checked?: boolean;
	/** Unknown until the queued task's readiness can be read. */
	scheduled?: boolean;
};

const STUCK = new Set(["held", "stalled", "conflict"]);

function isViewer(actor: WorkMapActor, viewerId: string | undefined) {
	return Boolean(viewerId) && actor.type === "user" && actor.id === viewerId;
}

export function agentName(executor: string | null) {
	if (!executor || executor === "human") return null;
	if (executor === "t3" || executor === "any-local")
		return germanCopy("Local agent", "Lokaler Agent");
	return workExecutorLabel(executor as WorkExecutor);
}

/** Held and stalled reasons can quote a whole note from an agent. */
function stuckSummary(signal: WorkMapSignal) {
	if (signal.kind === "held") return heldSummary(signal.reason);
	if (
		signal.since &&
		/^(No progress since |Kein Fortschritt seit )/.test(signal.reason)
	) {
		const date = workDate(signal.since);
		return germanCopy(
			`No progress since ${date}.`,
			`Kein Fortschritt seit ${date}.`,
		);
	}
	return undefined;
}

/** Why queued work has not started, in plain words. */
function queuedReason(item: WorkMapItem, blocked: WorkMapSignal | undefined) {
	if (blocked) return blocked.reason;
	if (item.attemptState === "queued")
		return germanCopy(
			"Waiting for a free agent.",
			"Wartet auf einen freien Agenten.",
		);
	const agent = agentName(item.executor);
	if (agent)
		return germanCopy(
			`Waiting for ${agent} to pick it up.`,
			`Wartet auf Übernahme (${agent}).`,
		);
	if (item.executor === "human")
		return germanCopy(
			"Waiting for a person to start it.",
			"Wartet darauf, dass eine Person die Aufgabe beginnt.",
		);
	return germanCopy(
		"Nobody is assigned to do it yet.",
		"Die Aufgabe ist noch niemandem zugewiesen.",
	);
}

/**
 * Sorts accepted Work into Working, Waiting for you, Ready, Queued and Stuck.
 * Proposed work is left to Needs you. Work is running exactly when it is in
 * `running`, the list Home and Updates count: an agent that stopped reporting
 * is not in it, and one that still reports is working even while a question
 * is open.
 */
export function inProgressRows(
	map: Pick<WorkMap, "items"> & Partial<Pick<WorkMap, "projects">>,
	viewerId: string | undefined,
	running: ReadonlySet<string>,
	readiness?: QueuedReadiness,
): InProgressRow[] {
	const projectNames = new Map(map.projects?.map((p) => [p.id, p.name]));
	const rows = map.items
		.filter((item) => item.disposition === "accepted" || running.has(item.id))
		.map((item): InProgressRow => {
			const base = {
				id: item.id,
				title: item.title,
				projectName: item.projectId
					? projectNames.get(item.projectId)
					: undefined,
				executor: item.executor,
			};
			if (running.has(item.id))
				return {
					...base,
					group: "working",
					reason: null,
					since: item.lastEventAt,
					actor: null,
				};
			const mine = item.signals.find(
				(signal) =>
					signal.kind === "waiting_on_person" &&
					isViewer(signal.actor, viewerId),
			);
			if (mine)
				return {
					...base,
					group: "waiting",
					reason: mine.reason,
					since: mine.since,
					actor: mine.actor,
					interactionId: mine.interactionId,
				};
			const stuck =
				item.signals.find((signal) => STUCK.has(signal.kind)) ??
				item.signals.find((signal) => signal.kind === "waiting_on_person");
			const check = readiness?.get(item.id);
			const hold = stuck?.kind === "held" && check ? holdReason(check) : null;
			if (stuck)
				return {
					...base,
					group: "stuck",
					creditStopped: stuck.creditStopped,
					checked: stuck.kind === "held",
					reason: hold ?? stuck.reason,
					summary: hold ? undefined : stuckSummary(stuck),
					since: stuck.since,
					actor: stuck.actor,
					interactionId: stuck.interactionId,
				};
			const blocked = item.signals.find((signal) => signal.kind === "blocked");
			// Only Work readiness passes counts as ready to start.
			return {
				...base,
				group: check?.ready ? "ready" : "queued",
				scheduled: check
					? check.state === "not_before" &&
						Boolean(scheduledStart(check.reasons[0]?.detail ?? ""))
					: undefined,
				checked: true,
				blocked: !check?.ready && Boolean(blocked || check),
				reason: check
					? check.ready
						? queuedReason(item, undefined)
						: notReadyReason(check, blocked)
					: readiness && check === undefined
						? germanCopy(
								"Checking whether it can start.",
								"Es wird geprüft, ob die Aufgabe beginnen kann.",
							)
						: queuedReason(item, blocked),
				since: item.lastEventAt,
				actor: blocked?.actor ?? null,
			};
		});
	const blockers = rows.filter((row) => row.group === "stuck" || row.blocked);
	for (const matches of Map.groupBy(blockers, (row) =>
		row.title.trim(),
	).values()) {
		if (matches.length < 2) continue;
		for (const [project, peers] of Map.groupBy(
			matches,
			(row) => row.projectName,
		)) {
			for (const row of peers) {
				const parts = [row.title];
				if (project) parts.push(project);
				if (!project || peers.length > 1) {
					const prefix = row.id.slice(0, 8);
					const shared = peers.some(
						(peer) => peer !== row && peer.id.startsWith(prefix),
					);
					parts.push(`#${shared ? row.id : prefix}`);
				}
				row.linkTitle = parts.join(" · ");
			}
		}
	}
	return rows;
}
