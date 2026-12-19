import { describe, expect, it } from "vite-plus/test";
import type { AgentRuntimeConformanceHarness } from "./conformance-harness";

async function waitFor<T>(
	read: () => Promise<T>,
	done: (value: T) => boolean,
	timeoutMs = 2_000,
): Promise<T> {
	const until = Date.now() + timeoutMs;
	let value = await read();
	while (!done(value) && Date.now() < until) {
		await new Promise((resolve) => setTimeout(resolve, 25));
		value = await read();
	}
	return value;
}

export function describeAlarmsConformance(
	harness: AgentRuntimeConformanceHarness,
	fresh: () => string,
): void {
	describe("alarms", () => {
		it("keeps alarms sorted and cancels by id", async () => {
			const seen = await harness.withRuntime(fresh(), async ({ alarms }) => {
				const later = await alarms.schedule(Date.now() + 60_000, "later");
				const sooner = await alarms.schedule(Date.now() + 30_000, "sooner");
				const ordered = (await alarms.list()).map((a) => a.payload);
				const cancelled = await alarms.cancel(later.id);
				const again = await alarms.cancel(later.id);
				return {
					ordered,
					cancelled,
					again,
					left: (await alarms.list()).map((a) => a.id),
					sooner: sooner.id,
				};
			});
			expect(seen.ordered).toEqual(["sooner", "later"]);
			expect(seen.cancelled).toBe(true);
			expect(seen.again).toBe(false);
			expect(seen.left).toEqual([seen.sooner]);
		});

		it("delivers due alarms through the host timer and keeps the rest", async () => {
			const id = fresh();
			const future = await harness.withRuntime(id, async ({ alarms }) => {
				await alarms.schedule(Date.now() - 1, { job: "due" });
				return alarms.schedule(Date.now() + 60_000, { job: "later" });
			});
			// The host may run a past-due alarm on its own before the harness
			// asks, so wait for the delivery rather than for the helper.
			await harness.fireAlarm(id);
			const fired = await waitFor(
				() => harness.firedAlarms(id),
				(alarms) => alarms.length > 0,
			);
			expect(fired.map((a) => a.payload)).toEqual([{ job: "due" }]);
			const left = await harness.withRuntime(id, ({ alarms }) => alarms.list());
			expect(left.map((a) => a.id)).toEqual([future.id]);
		});
	});
}
