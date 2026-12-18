const REFRESH_INTERVAL_MS = 3000;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_CONSECUTIVE_FAILURES = 3;
const TERMINAL_STATUSES = [401, 403, 404, 410];

class ShareRequestError extends Error {
	constructor(readonly status: number) {
		super("Share unavailable");
	}
}

export async function shareRequest<Payload>(
	path: string,
	body: unknown,
): Promise<Payload> {
	const response = await fetch(path, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
		signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	if (!response.ok) throw new ShareRequestError(response.status);
	return (await response.json()) as Payload;
}

export function pollShareSession<Result>(
	refresh: () => Promise<Result>,
	onRefresh: (result: Result) => void,
	onUnavailable: () => void,
): () => void {
	let stopped = false;
	let pending = false;
	let consecutiveFailures = 0;
	const stop = () => {
		stopped = true;
		window.clearInterval(timer);
		document.removeEventListener("visibilitychange", onVisibilityChange);
	};
	const tick = async () => {
		if (stopped || pending || document.hidden) return;
		pending = true;
		try {
			const result = await refresh();
			if (stopped) return;
			consecutiveFailures = 0;
			onRefresh(result);
		} catch (error) {
			if (stopped) return;
			consecutiveFailures += 1;
			if (
				(error instanceof ShareRequestError &&
					TERMINAL_STATUSES.includes(error.status)) ||
				consecutiveFailures >= MAX_CONSECUTIVE_FAILURES
			) {
				stop();
				onUnavailable();
			}
		} finally {
			pending = false;
		}
	};
	const onVisibilityChange = () => {
		if (document.hidden) return;
		window.clearInterval(timer);
		timer = window.setInterval(tick, REFRESH_INTERVAL_MS);
		void tick();
	};
	let timer = window.setInterval(tick, REFRESH_INTERVAL_MS);
	document.addEventListener("visibilitychange", onVisibilityChange);
	return stop;
}
