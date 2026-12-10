import { describe, expect, it } from "vite-plus/test";
import { createLeaseRenewer } from "./lease-renewer";

describe("createLeaseRenewer", () => {
	const harness = (waits: number[]) => {
		let now = 1_000_000;
		const wait = async (ms: number) => {
			waits.push(ms);
			now += ms;
		};
		return { now: () => now, wait };
	};

	it("renews at a third of the remaining lease and reports a loss once", async () => {
		const waits: number[] = [];
		const clock = harness(waits);
		const lost: string[] = [];
		let calls = 0;
		const renewer = createLeaseRenewer({
			expiresAt: clock.now() + 90_000,
			now: clock.now,
			wait: clock.wait,
			onLost: (reason) => {
				lost.push(reason);
			},
			step: async () => {
				calls += 1;
				if (calls === 1)
					return { kind: "renewed", expiresAt: clock.now() + 90_000 };
				return { kind: "lost", reason: "server refused" };
			},
		});
		await renewer.done;
		expect(waits[0]).toBe(30_000);
		expect(calls).toBe(2);
		expect(lost).toEqual(["server refused"]);
	});
});
