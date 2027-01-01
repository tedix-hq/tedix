/** Quiescence permits a check, never an input. Interaction and failed checks
 * latch until Continue; repeated movement must not extend the task's lifetime. */
export function macTakeover(
	notify: (reason: "move" | "manual" | "quiet" | "expired") => void,
) {
	let quiet: ReturnType<typeof setTimeout> | undefined;
	let expiry: ReturnType<typeof setTimeout> | undefined;
	let manual = false;
	let still = false;
	let generation = 0;
	/** Stop and every other clear. A check that started before one is stale. */
	let epoch = 0;
	/** Clicks, keys and scrolling only. Moving the pointer does not count. */
	let pressed = 0;
	function clear() {
		clearTimeout(quiet);
		clearTimeout(expiry);
		expiry = undefined;
		manual = false;
		still = false;
		generation++;
	}
	function input(move: boolean) {
		const first = !expiry;
		if (first) expiry = setTimeout(() => notify("expired"), 60_000);
		generation++;
		if (!move) pressed++;
		clearTimeout(quiet);
		still = false;
		const changed = !move && !manual;
		manual ||= !move;
		if (first || changed) notify(manual ? "manual" : "move");
		if (!manual)
			quiet = setTimeout(() => {
				still = true;
				notify("quiet");
			}, 650);
	}
	return {
		clear() {
			epoch++;
			clear();
		},
		input,
		active: () => !!expiry,
		async resume(explicit: boolean, check: () => Promise<boolean>) {
			if (!expiry || (!explicit && (manual || !still))) return false;
			// The pointer is on its way from Continue back to the work, so
			// only a click, key or scroll cancels a Continue the person pressed.
			const at = explicit ? pressed : generation;
			const started = epoch;
			const safe = await check();
			if (epoch !== started || (explicit ? pressed : generation) !== at)
				return false;
			if (!safe) {
				input(false);
				return false;
			}
			// Also ends a second Continue that is still checking.
			epoch++;
			clear();
			return true;
		},
	};
}
