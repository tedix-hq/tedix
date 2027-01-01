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
		clear,
		input,
		active: () => !!expiry,
		async resume(explicit: boolean, check: () => Promise<boolean>) {
			if (!expiry || (!explicit && (manual || !still))) return false;
			const at = generation;
			const safe = await check();
			if (generation !== at) return false;
			if (!safe) {
				input(false);
				return false;
			}
			clear();
			return true;
		},
	};
}
