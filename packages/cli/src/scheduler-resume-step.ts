import * as z from "zod";

/**
 * After a restart every interrupted run is ready at once, and a run's memory
 * use shows only after it started. So they come back one at a time.
 */
export const RESUME_STEP_MS = 30_000;
/** A waiting run is asked again by its runner; one that stopped asking is gone. */
const FORGOTTEN_MS = 10 * 60_000;
/** New Work and turns stop waiting this long after a run last asked. */
const HOLD_MS = 2 * 60_000;

/** The pause shrinks to a third while memory is well above the floor. */
export function resumeStepFor(
	baseMs: number,
	availableBytes: number,
	floorBytes: number,
) {
	if (availableBytes >= 3 * floorBytes) return Math.round(baseMs / 3);
	if (availableBytes >= 2 * floorBytes) return Math.round((baseMs * 2) / 3);
	return baseMs;
}

const Asked = z.record(z.string(), z.number()).default({});

/** Kept in the machine admission state, so all runners here share the steps. */
export const Resumes = z
	.object({
		lastAt: z.number().default(0),
		/** Whether the last step went to urgent Work, which takes turns. */
		lastUrgent: z.boolean().default(false),
		/** Receipt path to the last time that run asked and had to wait. */
		waiting: Asked,
		/** The same for urgent Work, interrupted or new. */
		urgent: Asked,
		/** Runs their runner is starting now and that have not asked yet. */
		trying: Asked,
		back: z.array(z.string()).default([]),
		reason: z.string().default(""),
	})
	.default({
		lastAt: 0,
		lastUrgent: false,
		waiting: {},
		urgent: {},
		trying: {},
		back: [],
		reason: "",
	});
type Resumes = z.infer<typeof Resumes>;

function forget(resumes: Resumes, now: number) {
	for (const asked of [resumes.waiting, resumes.urgent, resumes.trying])
		for (const [receipt, askedAt] of Object.entries(asked))
			if (now - askedAt > FORGOTTEN_MS) delete asked[receipt];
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

const fresh = (asked: Record<string, number>, now: number) =>
	Object.keys(asked).filter((receipt) => now - asked[receipt]! < HOLD_MS);

/** Why this run waits for another one's turn, if it does. */
function turnHold(
	resumes: Resumes,
	receipt: string,
	urgent: boolean,
	now: number,
) {
	const others = (asked: Record<string, number>) =>
		fresh(asked, now).filter((other) => other !== receipt);
	if (!urgent)
		return !resumes.lastUrgent && others(resumes.urgent).length
			? "urgent Work starts next"
			: null;
	return resumes.lastUrgent &&
		others(resumes.waiting).some((other) => !(other in resumes.urgent))
		? "an interrupted run starts next"
		: null;
}

/**
 * Lets this interrupted or urgent run start now, or records that it waits and
 * returns why.
 */
export function takeResumeStep(
	resumes: Resumes,
	receipt: string,
	{
		memoryHold,
		now,
		stepMs,
		urgent = false,
		interrupted = true,
	}: {
		memoryHold: string | null;
		now: number;
		stepMs: number;
		urgent?: boolean;
		interrupted?: boolean;
	},
): string | null {
	forget(resumes, now);
	delete resumes.trying[receipt];
	const reason =
		memoryHold ??
		(now - resumes.lastAt < stepMs
			? `interrupted runs start one every ${Math.round(stepMs / 1000)} s`
			: turnHold(resumes, receipt, urgent, now));
	if (reason) {
		if (interrupted) {
			resumes.waiting[receipt] = now;
			resumes.reason = reason;
		}
		if (urgent) resumes.urgent[receipt] = now;
		return reason;
	}
	delete resumes.waiting[receipt];
	delete resumes.urgent[receipt];
	resumes.lastAt = now;
	resumes.lastUrgent = urgent;
	if (interrupted && !resumes.back.includes(receipt))
		resumes.back.push(receipt);
	return null;
}

/**
 * The run of one runner to start now. Its other waiting runs stay counted:
 * a pass over a long list takes longer than the hold lasts.
 */
export function resumeTurn(
	resumes: Resumes,
	{
		mine,
		gone,
		open,
		now,
	}: {
		mine: (receipt: string) => boolean;
		/** A waiting run that no longer has anything to continue. */
		gone: (receipt: string) => boolean;
		/** The step is over and memory allows one more run. */
		open: boolean;
		now: number;
	},
): string | null {
	forget(resumes, now);
	for (const asked of [resumes.waiting, resumes.urgent])
		for (const receipt of Object.keys(asked).filter(mine))
			if (gone(receipt)) delete asked[receipt];
			else asked[receipt] = now;
	if (!open) return null;
	const next = [
		...Object.keys(resumes.urgent),
		...Object.keys(resumes.waiting),
	].find(
		(receipt) =>
			mine(receipt) &&
			!turnHold(resumes, receipt, receipt in resumes.urgent, now),
	);
	if (next) resumes.trying[next] = now;
	return next ?? null;
}

/**
 * Drops a run its runner tried to start and that never asked for its step:
 * something else holds it, so it holds nothing back.
 */
export function endResumeTurn(resumes: Resumes, receipt: string) {
	if (!(receipt in resumes.trying)) return;
	delete resumes.trying[receipt];
	delete resumes.waiting[receipt];
	delete resumes.urgent[receipt];
}

/**
 * Keeps the waiting runs of a runner that cannot try them now. They stay
 * counted and hold back neither new Work nor another run.
 */
export function setAsideResumes(
	resumes: Resumes,
	mine: (receipt: string) => boolean,
	now: number,
) {
	forget(resumes, now);
	for (const asked of [resumes.waiting, resumes.urgent])
		for (const receipt of Object.keys(asked).filter(mine))
			asked[receipt] = now - HOLD_MS;
	for (const receipt of Object.keys(resumes.trying).filter(mine))
		delete resumes.trying[receipt];
}

/** Why new Work waits for interrupted runs, if it does. */
export function newWorkHold(resumes: Resumes, now: number): string | null {
	const waiting = fresh(resumes.waiting, now).length;
	return waiting
		? `${waiting} interrupted runs come back first; new runs are held`
		: null;
}
