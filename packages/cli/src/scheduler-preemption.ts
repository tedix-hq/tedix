import * as z from "zod";
import { readReceipt } from "./scheduler-admission-receipts";

/**
 * Urgent Work that asked a lower-priority run to pause, keyed by the paused
 * run's receipt. Once paused, the entry keeps one slot for the urgent run
 * until it starts, and one for the paused run until it resumes.
 */
export const Preemptions = z
	.record(
		z.string(),
		z.object({
			urgentItemId: z.string(),
			urgentTitle: z.string().optional(),
			urgentReceipt: z.string(),
			requestedAt: z.number(),
			pausedAt: z.number().optional(),
			urgentStarted: z.boolean().optional(),
		}),
	)
	.default({});
type Preemptions = z.infer<typeof Preemptions>;

/** A pause request no run answered, or an urgent run that never started, stops holding slots. */
const PREEMPTION_REQUEST_TTL_MS = 10 * 60_000;
const PREEMPTION_URGENT_START_TTL_MS = 15 * 60_000;
const PREEMPTION_STOP_GRACE_MS = 2 * 60_000;
/** Paused runs give up their slot only to urgent Work. */
const PAUSABLE_PRIORITIES = { low: 0, normal: 1 } as const;

export interface PreemptionRequest {
	urgentItemId: string;
	urgentTitle?: string;
	requestedAt: number;
}

/** Slots kept for urgent runs that have not started and for paused runs. */
export function preemptionHolds(
	preemptions: Preemptions,
	active: ReadonlyMap<string, string | undefined>,
	receipt?: string,
) {
	const now = Date.now();
	let held = 0;
	for (const [victim, entry] of Object.entries(preemptions)) {
		if (!entry.pausedAt) {
			if (now - entry.requestedAt > PREEMPTION_REQUEST_TTL_MS)
				delete preemptions[victim];
			continue;
		}
		if (active.has(entry.urgentReceipt)) entry.urgentStarted = true;
		const stopped =
			!active.has(victim) && readReceipt(victim).row?.phase === "paused";
		// A run still stopping is counted as active. One that never stopped
		// or has resumed holds nothing.
		if (!stopped && now - entry.pausedAt > PREEMPTION_STOP_GRACE_MS) {
			delete preemptions[victim];
			continue;
		}
		// The paused run's slot is kept for the urgent run until it starts,
		// then for the paused run until it resumes.
		if (
			!entry.urgentStarted &&
			now - entry.pausedAt < PREEMPTION_URGENT_START_TTL_MS
		) {
			if (entry.urgentReceipt !== receipt) held++;
		} else if (stopped && victim !== receipt) held++;
	}
	return held;
}

export function requestPause(
	preemptions: Preemptions,
	active: ReadonlyMap<string, string | undefined>,
	urgent: { itemId: string; title?: string; receipt: string },
) {
	const victims = [...active.keys()]
		.filter((path) => !preemptions[path])
		.map((path) => ({ path, ...readReceipt(path) }))
		.filter(
			({ row, liveProcess }) =>
				liveProcess &&
				row?.phase === "running" &&
				row.pausable === true &&
				!!row.attemptId &&
				!!row.itemId &&
				row.itemId !== urgent.itemId &&
				row.priority !== undefined &&
				row.priority in PAUSABLE_PRIORITIES,
		)
		.sort(
			(a, b) =>
				PAUSABLE_PRIORITIES[
					a.row!.priority as keyof typeof PAUSABLE_PRIORITIES
				] -
					PAUSABLE_PRIORITIES[
						b.row!.priority as keyof typeof PAUSABLE_PRIORITIES
					] ||
				// The run that started last loses the least work.
				(b.row!.startedAt ?? 0) - (a.row!.startedAt ?? 0),
		);
	const victim = victims[0];
	if (!victim) return null;
	preemptions[victim.path] = {
		urgentItemId: urgent.itemId,
		...(urgent.title ? { urgentTitle: urgent.title } : {}),
		urgentReceipt: urgent.receipt,
		requestedAt: Date.now(),
	};
	return {
		itemId: victim.row!.itemId!,
		title: victim.row!.title,
		receipt: victim.path,
	};
}
