/**
 * Starts a run and lists it as this runner's own until it ends. A run already
 * listed keeps its entry, and nothing starts. On 26 Dec 2026 a wake request
 * replaced the entry of a run the pass had just started, was refused, and
 * removed the entry when it ended. The next sweep took the live run for one
 * left by an earlier runner and stopped its agent.
 */
export function startOwnRun(
	running: Map<string, Promise<unknown>>,
	itemId: string,
	run: () => Promise<unknown>,
): boolean {
	if (running.has(itemId)) return false;
	const task = run().finally(() => releaseOwnRun(running, itemId, task));
	running.set(itemId, task);
	return true;
}

/** Removes only the entry it is given: another run may have started since. */
export function releaseOwnRun(
	running: Map<string, Promise<unknown>>,
	itemId: string,
	task: Promise<unknown> | undefined,
) {
	if (task && running.get(itemId) === task) running.delete(itemId);
}
