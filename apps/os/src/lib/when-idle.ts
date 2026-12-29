/** Safari has no idle callback; a short wait stands in for it. */
export function whenIdle(run: () => void): () => void {
	if (typeof requestIdleCallback === "undefined") {
		const timer = setTimeout(run, 200);
		return () => clearTimeout(timer);
	}
	const id = requestIdleCallback(run, { timeout: 2_000 });
	return () => cancelIdleCallback(id);
}
