/**
 * Call `expire` once `ms` of this process's own free time has passed without
 * an answer. A runner busy with its own work can hold its event loop for many
 * seconds while the other side has already answered; a plain timer then fires
 * first and blames it. Here a late tick counts only the time it asked for, and
 * the final check yields once so an answer that arrived during a stall is read.
 */
export function answerDeadline(ms: number, expire: () => void, step = 1_000) {
	let remaining = ms;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let immediate: ReturnType<typeof setImmediate> | undefined;
	const arm = () => {
		const wait = Math.min(step, remaining);
		const armedAt = Date.now();
		timer = setTimeout(() => {
			remaining -= Math.min(Date.now() - armedAt, wait);
			if (remaining > 0) arm();
			else immediate = setImmediate(expire);
		}, wait);
	};
	arm();
	return () => {
		clearTimeout(timer);
		if (immediate) clearImmediate(immediate);
	};
}
