/**
 * The agent, or a server it runs behind, was too slow or unreachable to
 * answer. Nothing is known to be wrong with it: callers wait and try again
 * instead of treating the agent as broken or a run as lost.
 */
export class AgentUnavailable extends Error {}

/** Pauses before another preparation attempt after an unavailable agent. */
export const PREPARE_RETRY_WAITS_MS = [10_000, 30_000];

/** Run a read or an idempotent setup again while the agent is only unavailable. */
export async function whileAgentUnavailable<T>(
	run: () => Promise<T>,
	wait: (ms: number) => Promise<void> = (ms) =>
		new Promise((done) => setTimeout(done, ms)),
	waits: readonly number[] = PREPARE_RETRY_WAITS_MS,
): Promise<T> {
	for (let attempt = 0; ; attempt++) {
		try {
			return await run();
		} catch (error) {
			const pause = waits[attempt];
			if (!(error instanceof AgentUnavailable) || pause === undefined)
				throw error;
			await wait(pause);
		}
	}
}
