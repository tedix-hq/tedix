import { expect, test } from "bun:test";
import type { Glance } from "./mac-picture";
import { waitForStep } from "./mac-show";

test("waits for the person and the page, not for its own arrow", async () => {
	const picture = (change: (light: Uint8Array) => void = () => {}): Glance => {
		const light = new Uint8Array(100);
		change(light);
		return { width: 10, height: 10, light };
	};
	const run = async (
		at: (ms: number) => Glance,
		acted: (ms: number) => number | undefined = () => undefined,
		atLeast = 0,
	) => {
		let time = 1000;
		const controller = new AbortController();
		await waitForStep({
			before: picture(),
			glance: () => at(time - 1000),
			acted: () => acted(time - 1000),
			ignore: [{ x: 0, y: 0, width: 1000, height: 100 }],
			atLeast,
			signal: controller.signal,
			now: () => time,
			wait: async (ms) => {
				time += ms;
				if (time > 21_000) controller.abort();
			},
		});
		return controller.signal.aborted ? undefined : time - 1000;
	};
	const page = picture((light) => light.fill(200, 40, 60));
	const arrow = picture((light) => light.fill(200, 0, 10));
	expect(await run(() => arrow)).toBeUndefined();
	expect(await run((ms) => (ms < 2000 ? arrow : page))).toBe(2750);
	// A video, and a step that was already checked once.
	const video = (ms: number) =>
		picture((light) => light.fill((ms / 5) % 250, 40, 60));
	expect(await run(video)).toBeGreaterThanOrEqual(4000);
	expect(await run(() => page, undefined, 8000)).toBe(8000);
	// Typing where nothing visible changes yet: the last key counts.
	expect(
		await run(
			() => arrow,
			(ms) => (ms < 1000 ? undefined : 1000 + Math.min(ms, 3000)),
		),
	).toBe(3750);
});
