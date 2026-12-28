import * as z from "zod";

/**
 * After a restart every interrupted run is ready at once, and a run's memory
 * use shows only after it started. So they come back one at a time.
 */
export const RESUME_STEP_MS = 30_000;
/** A waiting run asks again on every pass; one that stopped asking is gone. */
const FORGOTTEN_MS = 10 * 60_000;
/** New Work starts again this long after a waiting run last asked. */
const NEW_WORK_HOLD_MS = 2 * 60_000;

/** Kept in the machine admission state, so all runners here share the steps. */
export const Resumes = z
	.object({
		lastAt: z.number().default(0),
		/** Receipt path to the last time that run asked and had to wait. */
		waiting: z.record(z.string(), z.number()).default({}),
		back: z.array(z.string()).default([]),
		reason: z.string().default(""),
	})
	.default({ lastAt: 0, waiting: {}, back: [], reason: "" });
type Resumes = z.infer<typeof Resumes>;

function forget(resumes: Resumes, now: number) {
	for (const [receipt, askedAt] of Object.entries(resumes.waiting))
		if (now - askedAt > FORGOTTEN_MS) delete resumes.waiting[receipt];
	// A later restart is counted on its own.
	if (
		!Object.keys(resumes.waiting).length &&
		now - resumes.lastAt > FORGOTTEN_MS
	)
		resumes.back = [];
}

export function resumeProgress(resumes: Resumes, now: number) {
	forget(resumes, now);
	const waiting = Object.keys(resumes.waiting).length;
	if (!waiting) return null;
	const back = resumes.back.length;
	return {
		back,
		waiting,
		reason: resumes.reason,
		summary: `After a restart ${back} of ${back + waiting} interrupted runs are back; ${waiting} wait: ${resumes.reason}`,
	};
}

/**
 * Lets this interrupted run come back now, or records that it waits and
 * returns why.
 */
export function takeResumeStep(
	resumes: Resumes,
	receipt: string,
	{
		memoryHold,
		now,
		stepMs,
	}: { memoryHold: string | null; now: number; stepMs: number },
): string | null {
	forget(resumes, now);
	const reason =
		memoryHold ??
		(now - resumes.lastAt < stepMs
			? `interrupted runs start one every ${stepMs / 1000} s`
			: null);
	if (reason) {
		resumes.waiting[receipt] = now;
		resumes.reason = reason;
		return reason;
	}
	delete resumes.waiting[receipt];
	resumes.lastAt = now;
	if (!resumes.back.includes(receipt)) resumes.back.push(receipt);
	return null;
}

/** Why new Work waits for interrupted runs, if it does. */
export function newWorkHold(resumes: Resumes, now: number): string | null {
	const waiting = Object.values(resumes.waiting).filter(
		(askedAt) => now - askedAt < NEW_WORK_HOLD_MS,
	).length;
	return waiting
		? `${waiting} interrupted runs come back first; new runs are held`
		: null;
}
