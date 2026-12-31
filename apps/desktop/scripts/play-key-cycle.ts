import type { Keyboard } from "playwright";
import { setTimeout as sleep } from "node:timers/promises";

/** Replay a reviewed pattern against an isolated browser, never the host. */
export async function playKeyCycle(
	keyboard: Pick<Keyboard, "up" | "down">,
	beats: string[],
	interval: number,
	duration: number,
) {
	const held = new Set<string>();
	const start = performance.now();
	try {
		for (let i = 0; i * interval < duration; i++) {
			const keys = beats[i % beats.length]!;
			if (performance.now() - start >= (i + 1) * interval)
				throw Error("Missed key deadline");
			for (const k of held)
				if (!keys.includes(k)) {
					await keyboard.up(k);
					held.delete(k);
				}
			for (const k of keys)
				if (!held.has(k)) {
					held.add(k);
					await keyboard.down(k);
				}
			await sleep(
				Math.max(
					0,
					start + Math.min(duration, (i + 1) * interval) - performance.now(),
				),
			);
		}
	} finally {
		for (const k of held) await keyboard.up(k);
	}
}
