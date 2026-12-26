import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import type {
	WorkMap,
	WorkMapActor,
	WorkMapItem,
	WorkMapSignal,
} from "@tedix/api-contract/schemas/work-map";
import type { ProgressView } from "@/lib/work-home-search";
import { workExecutorLabel } from "./work-executor-labels";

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
 * Whether queued Work can start, from the readiness check runners make. A
 * null reason means the check could not be read; a missing entry, that it is
 * still loading.
 */
export type QueuedReadiness = ReadonlyMap<
	string,
	{ ready: boolean; reason: string | null }
>;

export type InProgressRow = {
	id: string;
	title: string;
	group: InProgressGroup;
	/** One plain sentence: why it is in this group. */
	reason: string | null;
	/** A recorded blocker or a readiness check that says it cannot start. */
	blocked?: boolean;
	executor: string | null;
	since: string | null;
	actor: WorkMapActor | null;
	interactionId?: string;
};

const RUNNING = new Set(["running", "retrying"]);
const STUCK = new Set(["held", "stalled", "conflict"]);

function isViewer(actor: WorkMapActor, viewerId: string | undefined) {
	return Boolean(viewerId) && actor.type === "user" && actor.id === viewerId;
}

export function agentName(executor: string | null) {
	if (!executor || executor === "human") return null;
	if (executor === "t3" || executor === "any-local") return "Local agent";
	return workExecutorLabel(executor as WorkExecutor);
}

/** Why queued work has not started, in plain words. */
function queuedReason(item: WorkMapItem, blocked: WorkMapSignal | undefined) {
	if (blocked) return blocked.reason;
	if (item.attemptState === "queued") return "Waiting for a free agent.";
	const agent = agentName(item.executor);
	if (agent) return `Waiting for ${agent} to pick it up.`;
	if (item.executor === "human") return "Waiting for a person to start it.";
	return "Nobody is assigned to do it yet.";
}

/**
 * Sorts accepted Work into Working, Waiting for you, Ready, Queued and Stuck.
 * Proposed work is left to Needs you. A stuck reason wins over a running
 * Attempt: an agent that stopped reporting is not working.
 */
export function inProgressRows(
	map: Pick<WorkMap, "items">,
	viewerId: string | undefined,
	readiness?: QueuedReadiness,
): InProgressRow[] {
	return map.items
		.filter((item) => item.disposition === "accepted")
		.map((item): InProgressRow => {
			const base = {
				id: item.id,
				title: item.title,
				executor: item.executor,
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
			if (stuck)
				return {
					...base,
					group: "stuck",
					reason: stuck.reason,
					since: stuck.since,
					actor: stuck.actor,
					interactionId: stuck.interactionId,
				};
			if (item.attemptState && RUNNING.has(item.attemptState))
				return {
					...base,
					group: "working",
					reason: null,
					since: item.lastEventAt,
					actor: null,
				};
			const blocked = item.signals.find((signal) => signal.kind === "blocked");
			const check = readiness?.get(item.id);
			// Only Work readiness passes counts as ready to start.
			return {
				...base,
				group: check?.ready ? "ready" : "queued",
				blocked: !check?.ready && Boolean(blocked || check?.reason),
				reason: check?.ready
					? queuedReason(item, undefined)
					: (check?.reason ??
						(readiness && !check
							? "Checking whether it can start."
							: queuedReason(item, blocked))),
				since: item.lastEventAt,
				actor: blocked?.actor ?? null,
			};
		});
}
