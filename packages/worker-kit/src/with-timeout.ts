/**
 * `promise`, or an `Error` reading "<label> timed out after <n>ms" once
 * `timeoutMs` pass. The timer is always cleared, and `Promise.race` handles a
 * rejection that arrives after the timeout. The work itself keeps running.
 */
export async function withTimeout<T>(
	promise: Promise<T>,
	timeoutMs: number,
	label: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
					timeoutMs,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}
