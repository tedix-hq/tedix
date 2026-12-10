import { expect, test } from "bun:test";
import { nextWatchDelay, runStatusWatch } from "./status-watch";

function harness(
	reads: Array<{ text: string; failed: boolean } | Error>,
	tty: boolean,
) {
	const controller = new AbortController();
	const out: string[] = [];
	const sleeps: number[] = [];
	let i = 0;
	return {
		out,
		sleeps,
		run: () =>
			runStatusWatch({
				read: async () => {
					const next = reads[i++];
					if (!next) throw new Error("exhausted");
					if (next instanceof Error) throw next;
					return next;
				},
				write: (t) => out.push(t),
				sleep: async (ms) => {
					sleeps.push(ms);
					if (i >= reads.length) controller.abort();
				},
				signal: controller.signal,
				intervalMs: 5000,
				tty,
			}),
	};
}

test("non-tty prints a new block only when the report changes", async () => {
	const h = harness(
		[
			{ text: "a", failed: false },
			{ text: "a", failed: false },
			{ text: "b", failed: false },
		],
		false,
	);
	await h.run();
	expect(h.out).toEqual(["a\n", "b\n"]);
	expect(h.sleeps).toEqual([5000, 5000, 5000]);
});

test("tty redraws in place and failures back off then recover", async () => {
	const h = harness(
		[
			{ text: "a", failed: true },
			new Error("boom"),
			{ text: "a", failed: false },
		],
		true,
	);
	await h.run();
	expect(h.out[0]?.startsWith("\u001b[H\u001b[2J")).toBe(true);
	expect(h.out).toHaveLength(3);
	expect(h.sleeps).toEqual([10000, 20000, 5000]);
});

test("backoff is capped", () => {
	expect(nextWatchDelay(5000, 0)).toBe(5000);
	expect(nextWatchDelay(5000, 20)).toBe(60000);
});
