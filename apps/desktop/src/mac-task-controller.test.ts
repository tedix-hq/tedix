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
	let pending: { run: () => void; delay: number } | undefined;
	const session = macTaskController({
		emit: (event) => events.push(event),
		words: spokenWords,
		setTimer: (run, delay) => {
			pending = { run, delay };
			return 1 as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer: () => {
			pending = undefined;
		},
	});
	return {
		session,
		events,
		elapse() {
			const timer = pending;
			pending = undefined;
			timer?.run();
			return timer?.delay;
		},
	};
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

test("continuing sound holds a possible Stop for at most three seconds", async () => {
	const { session, events, elapse } = controller();
	const speaking = () => true;
	session.overhear("Open Notes", speaking);
	session.hear("Open Notes");
	expect(session.delegate("notes")).toMatchObject({ type: "turn" });
	session.newTurn(true);
	session.overhear(" Stop.", speaking);
	session.hear(" Stop.");
	const handoff = session.delegate("delayed");
	expect(elapse()).toBe(1200);
	expect(elapse()).toBe(1200);
	expect(events).toEqual([]);
	expect(elapse()).toBe(600);
	expect(events).toEqual([{ type: "spokenStop" }]);
	expect(await handoff).toMatchObject({ type: "ignore" });
	expect(elapse()).toBeUndefined();
});

test("a delayed handoff keeps the rest of a sentence if Stop was not a command", async () => {
	const { session, events, elapse } = controller();
	const quiet = () => false;
	session.newTurn(true);
	session.overhear("Stop", quiet);
	session.hear("Stop");
	const handoff = session.delegate("request");
	const input = session.waitForStop();
	expect(input).toBeDefined();
	session.overhear(" watching.", quiet);
	session.hear(" watching.");
	expect(elapse()).toBe(1200);
	expect(await handoff).toEqual({
		type: "turn",
		id: "request",
		words: "Stop watching.",
	});
	expect(await input).toBe(true);
	expect(events).toEqual([]);
});

test("a handoff between Stop fragments waits 1200 ms from the final delta", async () => {
	const { session, events, elapse } = controller();
	const quiet = () => false;
	session.newTurn(true);
	session.overhear(" St", quiet);
	session.hear(" St");
	const handoff = session.delegate("split");
	expect(session.waitForStop()).toBeDefined();
	session.overhear("op.", quiet);
	session.hear("op.");
	expect(events).toEqual([]);
	expect(elapse()).toBe(1200);
	expect(events).toEqual([{ type: "spokenStop" }]);
	expect(await handoff).toEqual({ type: "ignore", reason: "late" });
});

test("a noise or more words neither drop nor delay a handed-off request", async () => {
	const { session, events, elapse } = controller();
	const quiet = () => false;
	const say = (delta: string) => {
		session.overhear(delta, quiet);
		session.hear(delta);
	};
	session.newTurn(true);
	say("Open Notes");
	expect(session.delegate("at-once")).toMatchObject({ words: "Open Notes" });

	// The handoff waits only while the words can still become a Stop.
	session.newTurn(true);
	say("St");
	const handoff = session.delegate("split");
	session.newTurn(true);
	say("art a timer");
	expect(elapse()).toBe(1200);
	expect(await handoff).toMatchObject({ words: "Start a timer" });
	expect(events).toEqual([]);
});

test("a pause inside a sentence does not turn its end into Stop", () => {
	const { session, events, elapse } = controller();
	const say = (delta: string) => {
		session.newTurn(true);
		session.overhear(delta, () => false);
	};
	for (const [first, rest] of [
		["Please don't", " stop."],
		["Type the word", " stop."],
		["Stop", " watching"],
		["Stop", " the music"],
	] as const) {
		say(first);
		// A lead-in is judged after 1200 ms; an unclosed Stop waits longer.
		if (first !== "Stop") elapse();
		say(rest);
		elapse();
	}
	expect(events).toEqual([]);
	say("Stop");
	expect(elapse()).toBe(3000);
	expect(events).toEqual([{ type: "spokenStop" }]);
});

test("a sound note does not extend the wait for a Stop", () => {
	for (const stop of ["Stop", "Stop."]) {
		const { session, events, elapse } = controller();
		session.overhear(stop, () => false);
		session.overhear(" [noise]", () => false);
		expect(elapse()).toBe(stop === "Stop" ? 3000 : 1200);
		expect(events).toEqual([{ type: "spokenStop" }]);
	}
});

test("input waits while a Stop is still being written down", () => {
	const { session } = controller();
	session.overhear(" St", () => false);
	expect(session.waitForStop()).toBeDefined();
});

test("the rest of an old reply neither captions nor drops the next request", () => {
	const { session, events } = controller();
	const at = (start: number) => ({ start, end: start + 200 });
	session.hear("Open Notes", at(0));
	session.delegate("1");
	session.running();
	session.say("Opening", at(1000));
	session.newTurn(true);
	session.interrupt("speech-onset");
	session.followSpeech();
	// Before the new words are written down.
	expect(session.say(" Notes", at(1200))).toBeUndefined();
	session.hear("Open Mail", at(1300));
	// Without a pause it is the same reply, even after the words end.
	expect(session.say(" now.", at(1600))).toBeUndefined();
	expect(session.delegate("2")).toMatchObject({ words: "Open Mail" });
	expect(events).toEqual([]);

	// A reply that does answer newer words without a request is still reported.
	session.running();
	session.newTurn(true);
	session.interrupt("speech-onset");
	session.followSpeech();
	session.hear("Open Maps", at(5000));
	expect(session.say("Mm.", at(5000))).toBeUndefined();
	expect(session.say("Which one?", at(6500))).toEqual({
		text: "Which one?",
		missed: true,
	});
	expect(events).toMatchObject([{ reason: "replyWithoutDelegation" }]);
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
