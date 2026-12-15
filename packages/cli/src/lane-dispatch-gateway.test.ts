import { expect, it, spyOn } from "bun:test";
import { createDispatcherCall } from "./lane-dispatch-gateway";
import { serialCalls } from "./lane-dispatch-calls";

it("logs only troubled Work reads, once with the Work Item id", async () => {
	const id = "11111111-1111-4111-8111-111111111111";
	const lines: Array<{ id: string | undefined; event: any }> = [];
	let mode: "fast" | "slow" | "retry" | "fail" = "fast";
	let attempts = 0;
	let now = 0;
	const clock = spyOn(performance, "now").mockImplementation(() => now);
	const call = createDispatcherCall({
		scope: [],
		ownerEnv: {},
		running: new Map(),
		queue: serialCalls(),
		cooldownUntil: () => 0,
		notePassProgress: () => {},
		log: (kind, workItemId, line) => {
			if (kind === "read-budget")
				lines.push({ id: workItemId, event: JSON.parse(line!) });
		},
		deps: {
			cli: async () => {
				attempts++;
				if (mode === "slow") now += 30_000;
				if (mode === "retry" && attempts === 1) throw new Error("ECONNRESET");
				if (mode === "fail") throw new Error("FORBIDDEN");
				return {} as never;
			},
		},
	});
	try {
		await call(["work", "get", id]);
		expect(lines).toHaveLength(0);
		mode = "slow";
		await call(["work", "get", id]);
		mode = "retry";
		attempts = 0;
		await call(["work", "get", id]);
		mode = "fail";
		await expect(call(["work", "get", id])).rejects.toThrow("FORBIDDEN");
		expect(
			lines.map((line) => [line.id, line.event.event, line.event.attempt]),
		).toEqual([
			[id, "read-succeeded", 1],
			[id, "read-succeeded", 2],
			[id, "read-failed", 1],
		]);
	} finally {
		clock.mockRestore();
	}
});
