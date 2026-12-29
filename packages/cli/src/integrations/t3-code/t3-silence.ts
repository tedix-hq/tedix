/** One per runner process. A quiet agent is no evidence that T3 is down. */
export function createT3ReadHealth() {
	let readFailed = false;
	return {
		answered() {
			readFailed = false;
		},
		unavailable() {
			readFailed = true;
		},
		async confirmBeforeLaunch(probe: () => Promise<unknown>) {
			if (!readFailed) return;
			// The read can fail for one thread alone. Only a failed host probe
			// should defer new tasks, and a successful one allows launches again.
			await probe();
			readFailed = false;
		},
	};
}

export const t3ReadHealth = createT3ReadHealth();
