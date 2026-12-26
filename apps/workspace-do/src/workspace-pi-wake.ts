import { PI_WAKE_RETRY_MS } from "./workspace-pi-alarm";

/**
 * The next wake of a chat's object. Only the workspace object can set an alarm,
 * and an earlier alarm holds back all its replies until the platform has stored
 * it, about 200 ms. So work that is due now starts here, at once, and the wake
 * the workspace already holds is its retry after a restart.
 */
export function createFacetWake(options: {
	/** Store the next wake with the workspace; null removes it. */
	save: (due: number | null) => Promise<void>;
	/** Run the jobs that are due. */
	run: () => Promise<void>;
	/** Work nobody waits for. */
	background: (work: Promise<unknown>) => void;
}) {
	/** What Lifecycle asked for last. */
	let wanted: number | null = null;
	/** A wake the workspace is known to hold; null when there may be none. */
	let held: number | null = null;
	let saves = Promise.resolve();
	let saving = 0;
	let running: Promise<void> | undefined;
	let again = false;

	function save(due: number | null) {
		// Until the removal is answered, nothing may count on the old wake.
		if (due === null) held = null;
		saving += 1;
		const saved = saves
			.then(() => options.save(due))
			.then(() => {
				if (due !== null) held = due;
			})
			.finally(() => {
				saving -= 1;
			});
		saves = saved.catch(() => {});
		return saved;
	}

	/** Is a wake stored that comes no later than `latest`? */
	const holds = (latest: number) =>
		held !== null && held >= Date.now() && held <= latest;

	function start() {
		if (running) {
			again = true;
			return running;
		}
		running = (async () => {
			try {
				do {
					again = false;
					await options.run();
				} while (again);
			} finally {
				running = undefined;
			}
			if (wanted !== null && !holds(wanted)) await save(wanted);
		})();
		return running;
	}

	async function set(time: number | null) {
		if (time === null) {
			wanted = null;
			// A wake that stays only finds nothing to do.
			if (held !== null) options.background(save(null).catch(() => {}));
			return;
		}
		const now = Date.now();
		// Lifecycle asks for the next millisecond when a job is due.
		const due = time <= now + 1;
		const latest = due ? now + PI_WAKE_RETRY_MS : time;
		// An earlier wake may stay: it reads the jobs again and sets the next one.
		// A run asks for short fallbacks that its end replaces; the retry covers
		// those, and the end stores what is left.
		const needed = running ? Math.max(latest, now + PI_WAKE_RETRY_MS) : latest;
		if (!holds(needed)) await save(needed);
		wanted = time;
		if (due)
			options.background(
				Promise.resolve()
					.then(start)
					.catch((error: unknown) =>
						console.warn("Workspace Pi wake will retry", error),
					),
			);
	}

	return {
		get: () => wanted,
		set,
		/** The workspace stored a wake for `due` just before this call. */
		async covered(due: number) {
			if (saving) {
				// An older save may land after the workspace's own.
				await saves;
				held = null;
			} else held = due;
		},
		/** The workspace's alarm fired; it holds a retry until this answers. */
		async fired() {
			held = Date.now() + PI_WAKE_RETRY_MS;
			await start();
			if (wanted === null && held !== null) await save(null);
		},
	};
}
