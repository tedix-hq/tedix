import { expect, test } from "bun:test";
import { firstVisibleChange } from "./mac-frames";
import { without } from "./mac-show";
import {
	macTurnLedger,
	macTurnTiming,
	safeMacTurnTiming,
} from "./mac-turn-timing";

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

	const safe = safeMacTurnTiming({ ...report, request: "private" });
	expect(safe).toMatchObject({
		result: "interrupted",
		totalMs: 205,
		firstEffectMissing: "noActionSent",
		samples: [
			["plan", 0, 170],
			["review", 170, 35],
		],
	});
	expect(safe).not.toHaveProperty("request");
	expect(safeMacTurnTiming({ ...report, result: "private" })).toBeUndefined();
	expect(
		safeMacTurnTiming({ ...report, samples: [["private", 0, 1]] }),
	).toBeUndefined();
	expect(
		safeMacTurnTiming({ ...report, samples: [["plan", 0, 206, "private"]] }),
	).toBeUndefined();
});

test("a discarded plan and a scoped first effect are timed separately from checks and waiting", () => {
	let now = 1000;
	const turn = macTurnTiming(() => now);
	const first = turn.plan();
	now = 1100;
	const discard = first({
		readyAt: performance.timeOrigin + 1090,
		freshnessMs: 10,
		completionMs: 0,
	});
	const freshness = turn.stage("freshness");
	now = 1140;
	freshness();
	discard();
	const retry = turn.plan();
	now = 1160;
	retry({ freshnessMs: 0, completionMs: 0 });

	const dispatch = turn.stage("dispatch");
	now = 1190;
	dispatch();
	turn.sent(1170, 20);
	const picture = (...light: number[]) => ({
		width: light.length,
		height: 1,
		light: Uint8Array.from(light),
	});
	const check = firstVisibleChange(
		1170,
		picture(0, 0, 0, 0, 255),
		{ x: 200, y: 0, width: 800, height: 1000 },
		(frame) =>
			without(frame, [
				{ x: 600, y: 0, width: 200, height: 1000 }, // Control Mac bar
				{ x: 800, y: 0, width: 200, height: 1000 }, // Pointer
			]),
		turn.effect,
	);
	turn.explainMissingEffect(check.missing);
	expect(turn.report("reportedDone").firstEffectMissing).toBe(
		"noFrameAfterSend",
	);
	// The earlier change becomes part of the baseline. Then only a
	// change inside the task window and outside the masks counts.
	expect(check.observe(picture(0, 255, 0, 0, 255), 1169)).toBe(false);
	expect(check.observe(picture(0, 255, 0, 255, 255), 1173)).toBe(false);
	expect(check.observe(picture(0, 255, 0, 0, 0), 1174)).toBe(false);
	expect(check.observe(picture(255, 255, 0, 255, 0), 1175)).toBe(false);
	const noChange = turn.report("reportedDone");
	expect(safeMacTurnTiming(noChange)?.firstEffectMissing).toBe(
		"noVisibleChange",
	);
	expect(
		safeMacTurnTiming({ ...noChange, firstEffectMissing: "private" })
			?.firstEffectMissing,
	).toBe("notRecorded");
	expect(check.observe(picture(255, 255, 255, 255, 0), 1180)).toBe(true);

	const waiting = turn.stage("frameWait");
	now = 1200;
	waiting();
	const completion = turn.plan();
	now = 1250;
	completion({ freshnessMs: 0, completionMs: 35 });
	expect(safeMacTurnTiming(turn.report("reportedDone"))).toMatchObject({
		firstPlanMs: 90,
		firstSentMs: 170,
		firstEffectMs: 180,
		firstEffectMissing: null,
		planningMs: 125,
		freshnessMs: 50,
		discardedPlanMs: 90,
		discardedPlans: 1,
		sendingMs: 20,
		frameWaitMs: 10,
		completionCheckMs: 35,
	});
});

test("a turn that sends nothing says why with codes only", () => {
	let now = 5000;
	const ledger = macTurnLedger(() => now);
	const turn = macTurnTiming(() => now);
	const report = () =>
		safeMacTurnTiming({ ...turn.report("other"), ...ledger.take() });

	ledger.plan("first", 4900);
	ledger.discard("windowChanged");
	ledger.plan("first", 5000);
	ledger.event("live-no-delegation-5s");
	ledger.event("takeover");
	ledger.approve("once");
	now = 5300;
	ledger.step("targetChanged");
	expect(report()).toMatchObject({
		noInputReason: "targetChanged",
		interruption: "takeover",
		approval: "once",
		captureAgeMs: 300,
		discardReasons: { windowChanged: 1 },
	});
	// Taken: the next turn starts empty, and a new task drops the last one.
	expect(report()?.noInputReason).toBe("notPlanned");
	// Stop aborts the plan being asked for; without it the plan really failed.
	const plan = new AbortController();
	ledger.step("planFailed", plan.signal);
	expect(report()?.noInputReason).toBe("planFailed");
	plan.abort();
	ledger.step("planFailed", plan.signal);
	expect(report()).toMatchObject({
		noInputReason: "planAborted",
		lastStep: "planAborted",
	});
	const sent = macTurnTiming(() => now);
	sent.sent(now, 0);
	ledger.step("planFailed", plan.signal);
	expect(
		safeMacTurnTiming({ ...sent.report("stopped"), ...ledger.take() })
			?.noInputReason,
	).toBeNull();
	ledger.plan("second", now);
	ledger.discard("cursorMoved");
	ledger.plan("third", now);
	expect(report()).toMatchObject({ lastStep: null, discardReasons: {} });

	expect(
		safeMacTurnTiming({
			...turn.report("other"),
			lastStep: "private",
			interruption: "private",
			approval: "private",
			captureAgeMs: "private",
			discardReasons: { private: 1, windowChanged: "private" },
		}),
	).toMatchObject({
		noInputReason: "notPlanned",
		interruption: null,
		approval: null,
		captureAgeMs: null,
		discardReasons: {},
	});
});
