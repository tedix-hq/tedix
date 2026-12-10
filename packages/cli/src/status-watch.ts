/**
 * Loop behind `tedix status --watch [seconds]`. Reading, drawing, sleeping and
 * the clock are injected so the refresh, change detection and backoff rules
 * can be tested without a terminal or a network.
 */
export interface StatusWatchInput {
	/** One full read; returns the rendered text and whether any read failed. */
	read: () => Promise<{ text: string; failed: boolean }>;
	write: (text: string) => void;
	sleep: (ms: number, signal: AbortSignal) => Promise<void>;
	signal: AbortSignal;
	intervalMs: number;
	/** TTY: redraw in place. Otherwise print a new block only on change. */
	tty: boolean;
	maxBackoffMs?: number;
}

const CLEAR_AND_HOME = "\u001b[H\u001b[2J";

/** Delay before the next read: the interval, doubled per consecutive failure. */
export function nextWatchDelay(
	intervalMs: number,
	failures: number,
	maxBackoffMs = 60_000,
): number {
	if (failures <= 0) return intervalMs;
	return Math.min(
		Math.max(intervalMs, maxBackoffMs),
		intervalMs * 2 ** Math.min(failures, 10),
	);
}

export async function runStatusWatch(input: StatusWatchInput): Promise<void> {
	let last: string | undefined;
	let failures = 0;
	while (!input.signal.aborted) {
		let result: { text: string; failed: boolean };
		try {
			result = await input.read();
		} catch (error) {
			result = {
				text: `Status read failed: ${error instanceof Error ? error.message : String(error)}`,
				failed: true,
			};
		}
		if (input.signal.aborted) break;
		failures = result.failed ? failures + 1 : 0;
		if (result.text !== last) {
			input.write(
				input.tty ? CLEAR_AND_HOME + result.text + "\n" : result.text + "\n",
			);
			last = result.text;
		}
		try {
			await input.sleep(
				nextWatchDelay(input.intervalMs, failures, input.maxBackoffMs),
				input.signal,
			);
		} catch {
			break;
		}
	}
}
