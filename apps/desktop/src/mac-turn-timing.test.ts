import { expect, test } from "bun:test";
import { macTurnTiming, safeMacTurnTiming } from "./mac-turn-timing";

test("an interrupted turn retains relative stage timings without admitting diagnostic payloads", () => {
	let now = 1000;
	const turn = macTurnTiming(() => now);
	const planned = turn.stage("plan");
	now += 170;
	planned();
	const reviewed = turn.stage("review");
	now += 35;
	reviewed();
	const report = turn.report("interrupted");

	expect(safeMacTurnTiming({ ...report, request: "private" })).toEqual({
		result: "interrupted",
		totalMs: 205,
		samples: [
			["plan", 0, 170],
			["review", 170, 35],
		],
	});
	expect(safeMacTurnTiming({ ...report, result: "private" })).toBeUndefined();
	expect(
		safeMacTurnTiming({ ...report, samples: [["private", 0, 1]] }),
	).toBeUndefined();
	expect(
		safeMacTurnTiming({ ...report, samples: [["plan", 0, 206, "private"]] }),
	).toBeUndefined();
});
