import { expect, it, vi } from "vite-plus/test";
import {
	CACHE_TIER_BUDGET_MS,
	MAX_CONCURRENT_CACHE_READS,
	MAX_CONCURRENT_CACHE_WRITES,
	runCacheWrite,
	StepBudgetExceededError,
	withCacheReadBudget,
	withStepBudget,
} from "./step-budget";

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

// A fan-out of reads used to queue inside the runtime and trip every budget at
// once; a slot that is never released would skip every later read.
it("runs a request's cache reads four at a time and skips one that waits too long", async () => {
	vi.useFakeTimers();
	try {
		const ctx = {};
		let active = 0;
		let peak = 0;
		const finishers: Array<() => void> = [];
		const read = () =>
			withCacheReadBudget(
				"example_read",
				() => {
					active++;
					peak = Math.max(peak, active);
					return new Promise<string>((resolve) =>
						finishers.push(() => {
							active--;
							resolve("hit");
						}),
					);
				},
				undefined,
				undefined,
				ctx,
			);
		const reads = Array.from({ length: 6 }, read);
		await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS - 1);
		expect(active).toBe(MAX_CONCURRENT_CACHE_READS);
		finishers.splice(0, MAX_CONCURRENT_CACHE_READS).forEach((f) => f());
		await vi.advanceTimersByTimeAsync(0);
		// The two queued reads start now, each with a full budget of its own.
		expect(active).toBe(2);
		await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS - 1);
		finishers.splice(0).forEach((f) => f());
		await expect(Promise.all(reads)).resolves.toEqual(Array(6).fill("hit"));
		expect(peak).toBe(MAX_CONCURRENT_CACHE_READS);

		// Held reads keep their slots past their own budget trip.
		const held = Promise.allSettled(
			Array.from({ length: MAX_CONCURRENT_CACHE_READS }, read),
		);
		const skipped = Promise.allSettled([read()]);
		await vi.advanceTimersByTimeAsync(CACHE_TIER_BUDGET_MS);
		const [outcome] = await skipped;
		expect(outcome.status).toBe("rejected");
		expect((outcome as PromiseRejectedResult).reason).toBeInstanceOf(
			StepBudgetExceededError,
		);
		expect(active).toBe(MAX_CONCURRENT_CACHE_READS);
		finishers.splice(0).forEach((f) => f());
		await held;
		expect(active).toBe(0);
		// Every slot came back, so the next read runs at once.
		const next = read();
		await vi.advanceTimersByTimeAsync(0);
		expect(active).toBe(1);
		finishers.splice(0).forEach((f) => f());
		await expect(next).resolves.toBe("hit");
	} finally {
		vi.useRealTimers();
	}
});

// A synchronous stretch past the deadline used to be reported as a slow store
// and to drop a read that had already finished.
it("lets a finished read win a late timer and names a busy isolate as the slow phase", async () => {
	vi.useFakeTimers();
	const fakeNow = Date.now.bind(Date);
	let skew = 0;
	vi.spyOn(Date, "now").mockImplementation(() => fakeNow() + skew);
	const error = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		let finish!: (value: string) => void;
		const finished = withStepBudget(
			"example_step",
			100,
			new Promise<string>((resolve) => (finish = resolve)),
		);
		setTimeout(() => finish("hit"), 100);
		skew = 1_000;
		await vi.advanceTimersByTimeAsync(100);
		expect(await finished).toBe("hit");
		expect(error).not.toHaveBeenCalled();

		const hung = withStepBudget(
			"example_step",
			100,
			new Promise(() => {}),
		).catch((reason: unknown) => reason);
		skew = 2_000;
		await vi.advanceTimersByTimeAsync(100);
		await vi.advanceTimersByTimeAsync(1);
		expect(await hung).toBeInstanceOf(StepBudgetExceededError);
		const line = JSON.stringify(error.mock.calls);
		expect(line).toContain("isolate_busy");
		expect(line).toContain("lateMs");
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});

// A Cache API body that kept streaming past 2.5 s was abandoned and the whole
// snapshot read again from R2; a body that stops arriving must still trip.
it("keeps a streaming step alive while it progresses and trips it on a stall or the ceiling", async () => {
	vi.useFakeTimers();
	vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		let lastProgressAt: number | undefined;
		const streaming = (maxMs: number) => {
			let finish!: (value: string) => void;
			const step = withStepBudget(
				"example_stream",
				100,
				new Promise<string>((resolve) => (finish = resolve)),
				undefined,
				undefined,
				undefined,
				{ lastProgressAt: () => lastProgressAt, maxMs },
			).catch((reason: unknown) => reason);
			return { step, finish };
		};

		lastProgressAt = undefined;
		const progressing = streaming(500);
		for (let elapsed = 0; elapsed < 300; elapsed += 50) {
			await vi.advanceTimersByTimeAsync(50);
			lastProgressAt = Date.now();
		}
		progressing.finish("hit");
		expect(await progressing.step).toBe("hit");

		lastProgressAt = undefined;
		const stalled = streaming(500);
		await vi.advanceTimersByTimeAsync(50);
		lastProgressAt = Date.now();
		await vi.advanceTimersByTimeAsync(150);
		expect(await stalled.step).toBeInstanceOf(StepBudgetExceededError);

		lastProgressAt = undefined;
		const capped = streaming(300);
		let settled = false;
		void capped.step.then(() => (settled = true));
		for (let elapsed = 0; elapsed < 300; elapsed += 50) {
			await vi.advanceTimersByTimeAsync(50);
			lastProgressAt = Date.now();
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(settled).toBe(true);
		expect(await capped.step).toBeInstanceOf(StepBudgetExceededError);
	} finally {
		vi.useRealTimers();
		vi.restoreAllMocks();
	}
});
