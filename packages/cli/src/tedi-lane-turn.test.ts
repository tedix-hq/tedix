import { expect, test } from "bun:test";
import { createRuntimeStepPoller } from "./tedi-lane-turn";

test("throttles event bursts and flushes older pages before returning", async () => {
	const events = Array.from({ length: 252 }, (_, index) => ({
		id: `event-${index + 1}`,
		kind: "tool.started",
		sequence: index + 1,
		name: `tool-${index + 1}`,
	}));
	let available = 1;
	let now = 0;
	const calls: (string | undefined)[] = [];
	const logged: unknown[] = [];
	const poll = createRuntimeStepPoller(
		async (before) => {
			calls.push(before);
			const end = before ? Number(before) : available;
			const start = Math.max(0, end - 100);
			return {
				events: events.slice(start, end).reverse(),
				nextBefore: start ? String(start) : null,
			};
		},
		(step) => {
			logged.push(step.name);
		},
		() => now,
	);

	await poll(false);
	available = 250;
	for (let event = 0; event < 250; event++) await poll(false);
	expect(calls).toEqual([undefined]);
	expect(logged).toEqual(["tool-1"]);

	now += 3_000;
	await poll(false);
	expect(calls).toEqual([undefined, undefined]);
	expect(logged).toContain("tool-250");
	expect(logged).not.toContain("tool-101");

	available = events.length;
	await poll(true);
	expect(calls).toEqual([undefined, undefined, undefined, "152", "52"]);
	expect(logged).toHaveLength(events.length);
	expect(new Set(logged)).toEqual(new Set(events.map((event) => event.name)));
});
