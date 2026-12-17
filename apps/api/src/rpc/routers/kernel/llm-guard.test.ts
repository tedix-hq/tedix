import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { withIdleAbort } from "./llm-guard";

describe("withIdleAbort", () => {
	const idleMs = 100;

	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("ignores late progress after the pass is cleared", () => {
		const idle = withIdleAbort(idleMs, "test stream");

		idle.clear();
		idle.reset();
		vi.advanceTimersByTime(idleMs + 1);

		expect(idle.signal.aborted).toBe(false);
		expect(idle.timedOut).toBe(false);
	});

	it("extends the deadline on progress and ignores resets after timing out", () => {
		const idle = withIdleAbort(idleMs, "test stream");

		vi.advanceTimersByTime(idleMs - 1);
		idle.reset();
		vi.advanceTimersByTime(idleMs - 1);
		expect(idle.signal.aborted).toBe(false);

		vi.advanceTimersByTime(1);
		expect(idle.signal.aborted).toBe(true);
		expect(idle.timedOut).toBe(true);

		idle.reset();
		expect(vi.getTimerCount()).toBe(0);
	});
});
