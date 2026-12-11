import { expect, it } from "vite-plus/test";
import { MAX_CONCURRENT_CACHE_WRITES, runCacheWrite } from "./step-budget";

// Snapshot writes that queue past the lane starve reads of connection slots;
// writes that never leave the queue leave every cache tier empty.
it("runs a request's cache writes two at a time and finishes every one", async () => {
	const ctx = {};
	let active = 0;
	let peak = 0;
	const finishers: Array<() => void> = [];
	const writes = Array.from({ length: 5 }, () =>
		runCacheWrite(
			"example_write",
			() => {
				active++;
				peak = Math.max(peak, active);
				return new Promise<void>((resolve) =>
					finishers.push(() => {
						active--;
						resolve();
					}),
				);
			},
			{ ctx },
		),
	);
	// A streaming body starts at once even when the lane is full.
	const immediate = runCacheWrite("example_stream", async () => "streamed", {
		ctx,
		immediate: true,
	});
	await expect(immediate).resolves.toBe("streamed");

	for (let finished = 0; finished < 5; finished++) {
		await Promise.resolve();
		expect(active).toBeLessThanOrEqual(MAX_CONCURRENT_CACHE_WRITES);
		finishers.shift()!();
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
	await Promise.all(writes);
	expect(peak).toBe(MAX_CONCURRENT_CACHE_WRITES);
});
