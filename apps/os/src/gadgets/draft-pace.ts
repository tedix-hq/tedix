/**
 * How soon after a keystroke the safety copy is written. At once, so a page
 * closed in the next moment has it; a file so large that typing would feel it
 * is copied less often, `max` apart at most.
 */
export function draftPace(max: number) {
	let took = 0;
	return {
		get wait() {
			return took < 20 ? 0 : Math.min(max, took * 10);
		},
		/** Learn from how long a copy took, from start to answer. */
		async time<T>(write: () => Promise<T>): Promise<T> {
			const start = performance.now();
			try {
				return await write();
			} finally {
				took = performance.now() - start;
			}
		},
	};
}
