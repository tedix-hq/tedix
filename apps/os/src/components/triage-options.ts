import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";

export type TriageItem = Pick<
	WorkItem,
	| "id"
	| "title"
	| "priority"
	| "projectId"
	| "accountableOwnerType"
	| "accountableOwnerId"
	| "acceptanceContract"
	| "version"
	| "createdAt"
>;
export type TriageExit = "accept" | "decline" | "duplicate" | "snooze";
type TriageQueue = { projectId: string | null; count: number };

export const NO_PROJECT = "none";
export const EXIT_LABELS: Record<TriageExit, string> = {
	accept: "Accept",
	decline: "Decline",
	duplicate: "Duplicate",
	snooze: "Snooze",
};
export const SNOOZE_DAYS = {
	"1": "Tomorrow",
	"3": "In 3 days",
	"7": "In a week",
	"30": "In a month",
} as const;

/** When a snoozed proposal comes back: the same time of day, `days` later. */
export function snoozeUntil(days: number, now = new Date()): string {
	return new Date(now.getTime() + days * 86_400_000).toISOString();
}

/**
 * The queues a person can open: proposals with no project first, then every
 * project that has proposals waiting, busiest first. The open queue stays
 * listed when it is empty.
 */
export function triageQueueOptions(
	queues: readonly TriageQueue[],
	projectNames: ReadonlyMap<string, string>,
	selected: string | undefined,
): { value: string; label: string }[] {
	const waiting = new Map(
		queues.map((queue) => [queue.projectId ?? NO_PROJECT, queue.count]),
	);
	const projects = [
		...new Set([
			...queues.flatMap((queue) => (queue.projectId ? [queue.projectId] : [])),
			...(selected ? [selected] : []),
		]),
	].sort(
		(a, b) =>
			(waiting.get(b) ?? 0) - (waiting.get(a) ?? 0) ||
			(projectNames.get(a) ?? a).localeCompare(projectNames.get(b) ?? b),
	);
	return [
		{
			value: NO_PROJECT,
			label: `No project yet (${waiting.get(NO_PROJECT) ?? 0})`,
		},
		...projects.map((id) => ({
			value: id,
			label: `${projectNames.get(id) ?? "Project"} (${waiting.get(id) ?? 0})`,
		})),
	];
}
