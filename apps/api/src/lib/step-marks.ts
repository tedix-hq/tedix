import { coreStoreStats } from "@tedix/db/core-store/scope";

/**
 * Marks for one timing line: at each step the time since the start and the
 * database calls made so far with their summed time. A step whose time is
 * far above its database time was waiting on something else.
 */
export function stepMarks() {
	const startedAtMs = Date.now();
	const before = coreStoreStats();
	const callsBefore = before?.calls ?? 0;
	const statementMsBefore = before?.statementMs ?? 0;
	const steps: Record<string, number> = {};
	const mark = (step: string) => {
		steps[`${step}Ms`] = Date.now() - startedAtMs;
		const stats = coreStoreStats();
		if (!stats) return;
		steps[`${step}DbCalls`] = stats.calls - callsBefore;
		steps[`${step}DbMs`] = stats.statementMs - statementMsBefore;
	};
	return { steps, mark };
}
