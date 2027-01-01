import { expect, test } from "bun:test";
import {
	commitStep,
	macLiveSignal,
	macTaskController,
	type MacTaskEvent,
} from "./mac-task-controller";
import { spokenWords } from "./mac-turns";

function controller() {
	const events: MacTaskEvent[] = [];
	let pending: (() => void) | undefined;
	const session = macTaskController({
		emit: (event) => events.push(event),
		words: spokenWords,
		setTimer: (run) => {
			pending = run;
			return 1 as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer: () => {
			pending = undefined;
		},
	});
	return { session, events, elapse: () => pending?.() };
}

/** A live event as it arrives from Tedix Cloud or Azure. */
const delegation = (id: string, target?: string) =>
	macLiveSignal({
		type: "session.delegation.created",
		delegation: { id, target },
	});

test("only client delegations and text become signals", () => {
	expect(delegation("a")).toEqual({ type: "delegation", id: "a" });
	expect(delegation("a", "client")).toEqual({ type: "delegation", id: "a" });
	expect(delegation("a", "responses")).toBeUndefined();
	expect(delegation("")).toBeUndefined();
	expect(
		macLiveSignal({ type: "session.input_transcript.delta", delta: 7 }),
	).toBeUndefined();
});

test("a request runs once, and late or repeated handoffs run nothing", () => {
	const { session } = controller();
	session.hear("Open Notes");
	expect(session.delegate("a")).toEqual({
		type: "turn",
		id: "a",
		words: "Open Notes",
	});
	expect(session.delegate("a")).toEqual({
		type: "ignore",
		reason: "duplicate",
	});
	expect(session.delegate("b")).toEqual({ type: "ignore", reason: "late" });
	// New speech clears what was said before: an old handoff finds nothing.
	session.newTurn(false);
	expect(session.delegate("c")).toEqual({ type: "unasked", id: "c" });
});

test("a missing delegation is reported once with its reason", () => {
	const silent = controller();
	silent.session.hear("Open Notes");
	silent.session.speechEnded();
	silent.elapse();
	silent.session.say("Sure.");
	expect(silent.events).toEqual([
		{ type: "missingDelegation", reason: "noDelegation", heard: "Open Notes" },
	]);

	const answered = controller();
	answered.session.hear("Open Notes");
	expect(answered.session.say("Sure.")).toEqual({
		text: "Sure.",
		missed: true,
	});
	expect(answered.events).toMatchObject([{ reason: "replyWithoutDelegation" }]);

	const delegated = controller();
	delegated.session.hear("Open Notes");
	delegated.session.speechEnded();
	delegated.session.delegate("a");
	delegated.elapse();
	expect(delegated.events).toEqual([]);
});

test("Stop ends a pause at once and nothing is current again", async () => {
	const { session } = controller();
	session.takeover(1, "manual");
	const wait = session.pause!;
	expect(session.stop()).toBe(true);
	expect(await wait.promise).toBe(false);
	expect(session.current(1, true)).toBe(false);
	expect(session.takeover(2, "manual")).toEqual({ type: "ignore" });
	expect(session.stop()).toBe(false);
});

test("Stop from the main process counts while this page's interrupts are still on the way", () => {
	const { session } = controller();
	// The page counts each interrupt at once; the main process counts it on arrival.
	session.interrupt("speech-onset");
	session.interrupt("draft-revision");
	expect(session.takeover(1, "stop")).toEqual({ type: "stop" });
	// Other late news about replaced work still changes nothing.
	expect(session.takeover(1, "manual")).toEqual({ type: "ignore" });
	expect(session.takeover(1, "quiet")).toEqual({ type: "ignore" });
	expect(session.pause).toBeUndefined();
});

test("Continue does not resume a pause that a newer takeover replaced", async () => {
	const { session } = controller();
	session.takeover(1, "manual");
	const first = session.pause!;
	const answer = Promise.withResolvers<boolean>();
	const resumed = session.resume(
		() => undefined,
		() => answer.promise,
	);
	session.takeover(2, "manual");
	answer.resolve(true);
	expect(await resumed).toBe("stale");
	expect(await first.promise).toBe(false);
	expect(
		await session.resume(
			() => undefined,
			async () => false,
		),
	).toBe("held");
});

test("a step whose input went out is kept, a step that did not is not", () => {
	const progress = { lastDelivery: "", sent: [] as string[] };
	const step = { description: "Click Send", delivered: false };
	expect(commitStep(progress, { ...step, outcome: "Moved." })).toBe(false);
	expect(progress).toEqual({ lastDelivery: "", sent: [] });
	commitStep(progress, {
		...step,
		outcome: "Could not confirm the action.",
		delivered: true,
	});
	expect(progress.lastDelivery).toBe(
		"Click Send\nCould not confirm the action.",
	);
	expect(progress.sent).toHaveLength(1);
});

test("input that may have gone out is not planned again", () => {
	const progress = { lastDelivery: "", sent: [] as string[] };
	const step = {
		description: "Click Send",
		outcome: "Could not confirm the action.",
		delivered: false,
	};
	expect(commitStep(progress, step)).toBe(false);
	expect(commitStep(progress, { ...step, unconfirmed: true })).toBe(true);
	expect(progress.sent).toEqual(["Click Send\nCould not confirm the action."]);
});
