/** A warm API answers an authority check in well under a second. */
export const HEDGE_AFTER_MS = 3_000;
/** A second request needs room for the API's reads to answer, not just start. */
export const HEDGE_MIN_REMAINING_MS = 2_000;

/**
 * Ask once more on a new API request when the first is still unanswered,
 * and use whichever answers first. On 20 Dec 2026 one grant check landed on
 * a new API isolate that started it 18 s late and answered after the 26 s
 * budget, while the same API answered other grant checks in 150 ms; on 21 Dec
 * a session check reached the API 5.8 s late and missed its 10 s budget. A
 * failure or an inconclusive answer waits for the other request if it has
 * already started. An inconclusive answer is kept if neither decides.
 */
export function hedgeSlowCheck<T>(
	first: Promise<T>,
	deadline: number,
	startSecond: () => Promise<T>,
	isConclusive: (result: T) => boolean = () => true,
	afterMs = HEDGE_AFTER_MS,
): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		let outstanding = 1;
		let fallback: { result: T } | undefined;
		const fail = (error: unknown) => {
			if (--outstanding > 0) return;
			clearTimeout(timer);
			if (fallback) resolve(fallback.result);
			else reject(error);
		};
		const answer = (result: T) => {
			outstanding -= 1;
			if (outstanding > 0 && !isConclusive(result)) {
				fallback = { result };
				return;
			}
			clearTimeout(timer);
			resolve(fallback && !isConclusive(result) ? fallback.result : result);
		};
		const timer = setTimeout(() => {
			if (deadline - Date.now() < HEDGE_MIN_REMAINING_MS) return;
			outstanding += 1;
			startSecond().then(answer, fail);
		}, afterMs);
		first.then(answer, fail);
	});
}
