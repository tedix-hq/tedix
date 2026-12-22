import { afterEach, expect, test, vi } from "vite-plus/test";
import { runScheduledFanout } from "./scheduled-fanout";

afterEach(() => vi.useRealTimers());

test("runs four 70-second handlers at a time and finishes each tenant once", async () => {
	vi.useFakeTimers();
	const tenants = Array.from({ length: 12 }, (_, i) => i);
	const completed: number[] = [];
	let active = 0;
	let peak = 0;
	const errors = vi.fn();
	const fanout = runScheduledFanout(
		tenants,
		async (tenant, attempted) => {
			active++;
			peak = Math.max(peak, active);
			attempted();
			await new Promise((resolve) => setTimeout(resolve, 70_000));
			active--;
			completed.push(tenant);
			return "succeeded";
		},
		errors,
	);
	await vi.advanceTimersByTimeAsync(210_000);
	await fanout;
	expect(peak).toBe(4);
	expect(completed.sort((a, b) => a - b)).toEqual(tenants);
	expect(errors).not.toHaveBeenCalled();
});

test("a slow tenant does not block skips, failures or later tenants", async () => {
	vi.useFakeTimers();
	const completed: number[] = [];
	const errors = vi.fn();
	const fanout = runScheduledFanout(
		Array.from({ length: 10 }, (_, i) => i),
		async (tenant, attempted) => {
			if (tenant === 1) return "skipped";
			if (tenant === 2) throw new Error("readiness failed");
			attempted();
			await new Promise((resolve) =>
				setTimeout(resolve, tenant === 0 ? 70_000 : 1_000),
			);
			completed.push(tenant);
			if (tenant === 3) throw new Error("handler failed");
			return "succeeded";
		},
		errors,
	);
	await vi.advanceTimersByTimeAsync(10_000);
	expect(completed.sort()).toEqual([3, 4, 5, 6, 7, 8, 9]);
	await vi.advanceTimersByTimeAsync(60_000);
	expect(await fanout).toEqual({
		attempted: 8,
		succeeded: 7,
		skipped: 1,
		failed: 2,
	});
	expect(errors.mock.calls.map(([tenant]) => tenant).sort()).toEqual([2, 3]);
});
