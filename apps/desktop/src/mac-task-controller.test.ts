import { expect, test } from "bun:test";
import {
	commitStep,
	macLiveSignal,
	macTaskController,
	type MacTaskEvent,
} from "./mac-task-controller";
import { spokenWords } from "./mac-turns";

/** The controller on a virtual clock. */
function controller(pending: boolean | (() => boolean) = true) {
	const events: MacTaskEvent[] = [];
	const timers = new Map<
		number,
		{ run: () => void; delay: number; at: number }
	>();
	let now = 0;
	let next = 0;
	const session = macTaskController({
		pending: typeof pending === "function" ? pending : () => pending,
		emit: (event) => events.push(event),
		words: spokenWords,
		setTimer: (run, delay) => {
			timers.set(++next, { run, delay, at: now + delay });
			return next as unknown as ReturnType<typeof setTimeout>;
		},
		clearTimer: (timer) => {
			timers.delete(timer as unknown as number);
		},
	});
	/** Runs the next timer, if it is due by then. */
	const elapse = (by = Infinity) => {
		const first = [...timers].sort(([, a], [, b]) => a.at - b.at)[0];
		if (!first || first[1].at > by) return;
		timers.delete(first[0]);
		now = first[1].at;
		first[1].run();
		return first[1].delay;
	};
	return {
		session,
		events,
		elapse,
		/** To this time, running every timer due before or at it. */
		until(time: number) {
			while (elapse(time) !== undefined);
			now = time;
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

test("a renewed onset cannot release an earlier follow-up into a new revision", async () => {
	for (const [first, next] of [
		["Scratch", " that."],
		["Open Notes.", "Open Maps."],
	] as const) {
		const { session, events, until } = controller();
		const hear = (text: string) =>
			session.livePiece(text, () => false, session.hear);
		const onset = () =>
			session.onset(() => {
				session.newTurn(true);
				session.interrupt("speech-onset");
				session.followSpeech();
			}, true);

		hear("Choose the pear.");
		expect(session.delegate("pear")).toMatchObject({ type: "turn" });
		const pear = session.running();
		onset();
		hear(first);
		const followUp = session.delegate("follow-up");
		expect(followUp).toBeInstanceOf(Promise);
		expect(session.sameRequest(pear)).toBe(false);
		expect(session.say("I will do it.")).toBeUndefined();
		onset();
		hear(next);
		until(3000);

		if (first === "Scratch") {
			expect(await followUp).toMatchObject({ type: "cancelled", unsure: true });
			expect(events).toMatchObject([{ type: "unsureCancel" }]);
		} else {
			expect(await followUp).toEqual({ type: "ignore", reason: "late" });
			expect(session.delegate("maps")).toEqual({
				type: "turn",
				id: "maps",
				words: next,
			});
			expect(events).toEqual([]);
		}
	}
});

test("a reply to a handed-off follow-up releases only after the sentence is judged", async () => {
	for (const outcome of ["handoff", "call-off", "aside"] as const) {
		const { session, events, until } = controller();
		const onset = () => {
			session.newTurn(true);
			session.interrupt("speech-onset");
			session.followSpeech();
		};
		const hear = (text: string, end: number) =>
			session.livePiece(
				text,
				() => false,
				(delta) => session.hear(delta, { end }),
			);

		hear("Open the map.", 300);
		expect(session.delegate("map")).toMatchObject({ words: "Open the map." });
		session.running();
		session.say("Opening", { start: 400, end: 600 });
		onset();
		const followUp =
			outcome === "handoff"
				? "Continue with the map."
				: outcome === "call-off"
					? "Never"
					: "How far away is Mars?";
		hear(followUp, 1500);
		expect(
			session.say(" the map.", { start: 1400, end: 1700 }),
		).toBeUndefined();
		expect(session.say("About ", { start: 3000, end: 3200 })).toBeUndefined();
		expect(session.say("that far.")).toBeUndefined();
		expect(events).toEqual([]);
		const request =
			outcome === "handoff" ? session.delegate("resume") : undefined;
		if (outcome === "call-off") hear(" mind.", 3500);
		until(1200);

		if (outcome === "handoff") {
			expect(await request).toEqual({
				type: "turn",
				id: "resume",
				words: followUp,
			});
			expect(events).toEqual([]);
		} else if (outcome === "call-off") {
			expect(events).toMatchObject([{ type: "spokenCancel" }]);
		} else {
			expect(events).toEqual([
				{
					type: "missingDelegation",
					reason: "replyWithoutDelegation",
					heard: followUp,
				},
				{ type: "voiceReply", text: "About that far." },
			]);
			expect(session.heard).toBe("");
			onset();
			hear("Zoom in a little.", 5000);
			until(2400);
			expect(await session.delegate("zoom")).toEqual({
				type: "turn",
				id: "zoom",
				words: "Zoom in a little.",
			});
		}
	}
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

test("the reply after a sound note is shown, the rest of an earlier one is not", () => {
	for (const note of [
		[" [door slams]"],
		["(wind", " blowing)"],
		[" *cough*", " ♪"],
		["[keyboard clat"],
		["[Tür fällt zu]"],
	]) {
		const idle = () => {
			const { session, events, elapse } = controller(false);
			const noise = () => {
				session.newTurn(true);
				session.interrupt("speech-onset");
				session.followSpeech();
				for (const piece of note) session.overhear(piece, () => false);
			};
			return { session, events, elapse, noise };
		};
		const fresh = idle();
		fresh.noise();
		expect(fresh.session.say("Was that")).toMatchObject({ text: "Was that" });
		fresh.elapse();
		expect(fresh.session.say(" the door?")).toMatchObject({
			text: "Was that the door?",
			missed: false,
		});
		expect(fresh.events).toEqual([]);

		const earlier = idle();
		earlier.session.say("Your notes are", { start: 0, end: 900 });
		earlier.noise();
		expect(
			earlier.session.say(" open now,", { start: 1000, end: 1900 }),
		).toBeUndefined();
		// Timed by the part that stayed hidden, not by the onset.
		expect(
			earlier.session.say(" as asked.", { start: 2400, end: 2800 }),
		).toBeUndefined();
		// Nothing shows that an untimed fragment is not that same reply.
		expect(earlier.session.say(" Anything else?")).toBeUndefined();
		expect(
			earlier.session.say("Was that the door?", { start: 4500, end: 5200 }),
		).toMatchObject({ text: "Was that the door?" });
	}

	// A card or task that words could still call off keeps the reply hidden.
	const waiting = controller(() => true).session;
	waiting.newTurn(true);
	waiting.overhear(" [noise]", () => false);
	expect(waiting.say("Sure.")).toBeUndefined();
});

test("an idle onset needs no transcript for a fresh reply", () => {
	for (const timed of [false, true]) {
		const { session, events, until } = controller(false);
		session.newTurn(true);
		session.interrupt("speech-onset");
		session.followSpeech();
		if (timed) {
			// A repeated onset and punctuation still bring no words.
			session.newTurn(true);
			session.overhear("…", () => false);
		}
		expect(
			session.say("I heard something", timed ? { start: 800, end: 1200 } : {}),
		).toEqual({ text: "I heard something", missed: false });
		until(1400);
		expect(session.say(" nearby.")).toEqual({
			text: "I heard something nearby.",
			missed: false,
		});
		// A delayed input transcript still takes the turn and can be delegated.
		expect(session.hear("Open Calendar")).toBe("first");
		expect(session.delegate("calendar")).toMatchObject({
			type: "turn",
			words: "Open Calendar",
		});
		expect(events).toEqual([]);
	}
});

test("an idle onset can show a fresh reply after earlier words are discarded", async () => {
	for (const [words, outcome] of [
		["Scratch that.", "unsureCancel"],
		["Never mind.", "spokenCancel"],
		["And also the apple.", "turn"],
	] as const) {
		for (const timed of [false, true]) {
			const { session, events, until } = controller(false);
			const onset = () => {
				session.newTurn(true);
				session.interrupt("speech-onset");
				session.followSpeech();
			};
			const hear = (text: string) =>
				session.livePiece(text, () => false, session.hear);
			onset();
			hear("Choose the pear.");
			until(1400);
			onset();
			hear(` ${words}`);
			until(2800);

			const request = await session.delegate("earlier");
			if (outcome === "turn") {
				expect(request).toEqual({
					type: "turn",
					id: "earlier",
					words: `Choose the pear. ${words}`,
				});
				session.running();
				expect(events).toEqual([]);
			} else {
				expect(request).toMatchObject({ type: "cancelled" });
				expect(events).toMatchObject([{ type: outcome }]);
			}

			onset();
			expect(
				session.say("I heard a bump.", timed ? { start: 3000, end: 3600 } : {}),
			).toEqual({ text: "I heard a bump.", missed: false });
			onset();
			expect(session.say(" The rest of that reply.")).toBeUndefined();
		}
	}
});

test("an onset with no transcript keeps stale replies and pending work quiet", () => {
	const { session } = controller(false);
	session.say("Earlier answer", { start: 0, end: 900 });
	session.newTurn(true);
	expect(
		session.say(" still going", { start: 1900, end: 2200 }),
	).toBeUndefined();
	expect(session.say(" and going", { start: 3000, end: 3300 })).toBeUndefined();
	expect(session.say(" untimed")).toBeUndefined();
	expect(session.say("New answer", { start: 4301, end: 4500 })).toEqual({
		text: "New answer",
		missed: false,
	});

	let busy = true;
	const pending = controller(() => busy).session;
	pending.newTurn(true);
	expect(pending.say("untimed")).toBeUndefined();
	expect(pending.say("timed", { start: 900, end: 1100 })).toBeUndefined();
	busy = false;
	expect(pending.say("Free now", { start: 3500, end: 4000 })).toEqual({
		text: "Free now",
		missed: false,
	});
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

test("a negated modal Stop does not cancel a handed-off step without local onset", () => {
	for (const pieces of [
		["You should never", " stop!"],
		["You must ", "not halt."],
		["You shouldn’t ", "stop."],
		["You cannot stop."],
		["You should not cancel the task."],
		["You must not stop watching."],
	]) {
		const { session, events, until } = controller();
		const transcript = (delta: string) =>
			session.livePiece(delta, () => false, session.hear);
		transcript("Open Notes.");
		expect(session.delegate("notes")).toMatchObject({ type: "turn" });
		const revision = session.running();
		for (const piece of pieces) transcript(piece);
		until(3000);
		expect([pieces, events, session.current(revision)]).toEqual([
			pieces,
			[],
			true,
		]);
		expect(session.waitForStop()).toBeUndefined();

		transcript("Stop.");
		until(6000);
		expect(events).toEqual([{ type: "spokenStop" }]);
	}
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

/**
 * Pieces as live voice writes them, at their times in ms: when Control Mac
 * stopped, and what its words held by then.
 */
function spoken(pieces: [number, string][]) {
	const { session, events, elapse, until } = controller();
	for (const [time, piece] of pieces) {
		until(time);
		session.overhear(piece, () => false);
	}
	let last = pieces.at(-1)![0];
	for (let delay; !events.length && (delay = elapse(20_000)); last += delay);
	return events.length > 0;
}

test("a sound note does not break a Stop apart", () => {
	for (const pieces of [
		// Half a word outlasts the quiet gap a note fell into.
		[
			[0, " St"],
			[600, " [noise]"],
			[1200, "op"],
		],
		[
			[0, " St"],
			[600, "[noi"],
			[700, "se]"],
			[2399, "op."],
		],
		[
			[0, " St"],
			[1199, " (wind)"],
			[2000, " *cough*"],
			[2999, "op"],
		],
		[
			[0, " St"],
			[100, "[noi"],
			[200, "se]op."],
		],
		[
			[0, " St"],
			[100, " [noise]op. [noise]"],
		],
		[
			[0, "No, st"],
			[600, " ♪"],
			[1300, "op."],
		],
		// A split note never becomes words after the Stop.
		[
			[0, " Stop."],
			[600, " [noi"],
			[700, "se]"],
		],
		[
			[0, " Stop"],
			[600, " (wind"],
			[700, " blowing)"],
		],
		[
			[0, " Stop."],
			[600, " [noi"],
		],
		// A Stop written inside or after brackets is still one.
		[
			[0, "[st"],
			[100, "op]"],
		],
		[
			[0, "[stop"],
			[100, "]"],
		],
		[
			[0, "("],
			[100, " Stop."],
		],
		[
			[0, "[noi"],
			[1300, " Stop."],
		],
	] satisfies [number, string][][])
		expect([pieces, spoken(pieces)]).toEqual([pieces, true]);
});

test("a sound note neither makes a Stop nor carries one over other words", () => {
	for (const pieces of [
		// No note, or one after the gap: the pause ends the half word.
		[
			[0, " St"],
			[1200, "op"],
		],
		[
			[0, " St"],
			[1300, " [noise]"],
			[1400, "op"],
		],
		[
			[0, " St"],
			[600, " [noise]"],
			[2400, "op"],
		],
		// Repeated notes never pass the limit of continuing sound.
		[
			[0, " St"],
			[900, "♪"],
			[1800, "♪"],
			[2700, "♪"],
			[3000, "op"],
		],
		[
			[0, " St"],
			[600, " [noise]"],
			[700, "art a timer."],
		],
		[
			[0, " St"],
			[600, " [noise]"],
			[700, " op"],
		],
		[
			[0, " Sta"],
			[600, " [noise]"],
			[700, "op."],
		],
		[
			[0, " Stop."],
			[600, " (wind) and open Notes"],
		],
		[
			[0, " Stop"],
			[600, " [noi"],
			[700, "se] watching."],
		],
		[
			[0, "Please don't"],
			[600, " [noise]"],
			[700, " stop."],
		],
		[
			[0, "Type the word"],
			[600, " [noi"],
			[700, "se] stop."],
		],
		// A note that never closes may hold the rest of the sentence.
		[
			[0, " Stop"],
			[600, " (watching"],
		],
		[
			[0, " Stop"],
			[600, " *the"],
			[900, " music."],
		],
		[
			[0, " Stop"],
			[600, " [noi"],
			[900, " watching."],
		],
		[
			[0, " Stop"],
			[2500, " (watching"],
		],
	] satisfies [number, string][][])
		expect([pieces, spoken(pieces)]).toEqual([pieces, false]);
});

test("disconnect reads an unclosed note after Stop as words", async () => {
	const { session, events } = controller();
	session.takeover(1, "manual");
	session.overhear(" Stop", () => false);
	session.overhear(" (watching", () => false);
	session.disconnected();
	expect(events).toEqual([]);
	// A late Allow still resumes the waiting task.
	expect(
		await session.resume(
			() => undefined,
			async () => true,
		),
	).toBe("resumed");
});

/**
 * When an approved step went out or was cancelled, on the same clock as the
 * transcript. The first request may have been delegated without any onset.
 */
async function pendingStep(
	pieces: [number, string][],
	{
		onset = "prior",
		ready = 800,
		disconnect,
		cancels = "stopInDoubt",
	}: {
		onset?: "none" | "prior" | "fresh" | "after-words";
		ready?: number;
		disconnect?: number;
		cancels?: "stopInDoubt" | "abandonedNote";
	} = {},
) {
	const { session, events, until } = controller();
	const turn = () => {
		session.newTurn(true);
		session.interrupt("speech-onset");
		session.followSpeech();
	};
	if (onset !== "none") session.onset(turn, false);
	session.hear("Open Notes");
	session.delegate("notes");
	const revision = session.running();
	if (onset === "fresh") session.onset(turn, true);
	const writes: number[] = [];
	let settledAt: number | undefined;
	let now = 0;
	const allow = async () => {
		for (let hold; session.current(revision) && (hold = session.waitForStop());)
			await hold;
		if (session.current(revision)) writes.push(now);
		settledAt = now;
	};
	for (; now <= 6000; now += 100) {
		until(now);
		for (const [time, piece] of pieces) {
			if (time !== now) continue;
			if (session.listening()) session.confirmOnset(piece);
			session.overhear(piece, () => false);
			if (session.listening()) session.hear(piece);
		}
		if (onset === "after-words" && now === 700) session.onset(turn, true);
		if (now === disconnect) session.disconnected();
		if (now === ready) void allow();
		await Promise.resolve();
	}
	expect(events).toEqual(
		session.current(revision)
			? []
			: [{ type: cancels, revision: session.revision }],
	);
	expect(session.stopped).toBe(false);
	// A real new utterance can still confirm its onset and delegate another step.
	session.onset(turn, true);
	expect(session.listening()).toBe(true);
	expect(session.confirmOnset("Open Mail")).toBe(true);
	session.overhear("Open Mail", () => false);
	session.hear("Open Mail");
	const mail = session.delegate("mail");
	until(now + 3000);
	expect(await mail).toEqual({
		type: "turn",
		id: "mail",
		words: "Open Mail",
	});
	expect(session.current(session.running())).toBe(true);
	expect(session.current(revision)).toBe(false);
	return { writes, settledAt };
}

test("a held step settles without a write even if the first request had no onset", async () => {
	const pieces: [number, string][] = [
		[0, " [noi"],
		[600, " Stop."],
	];
	for (const onset of ["none", "prior", "fresh", "after-words"] as const) {
		expect(await pendingStep(pieces, { onset })).toEqual({
			writes: [],
			settledAt: 1800,
		});
	}
	for (const [ready, disconnect, settledAt] of [
		[1000, undefined, 1800],
		[2000, undefined, 2000],
		[800, 900, 900],
		[2000, 900, 2000],
	] as const) {
		expect(
			await pendingStep(pieces, { onset: "none", ready, disconnect }),
		).toEqual({
			writes: [],
			settledAt,
		});
	}
});

test("a Stop in a note that never closes cancels the step and keeps the session", async () => {
	for (const pieces of [
		[
			[0, " [noi"],
			[600, " Stop."],
		],
		[[0, " [noi Stop."]],
		[
			[0, " Stop"],
			[600, " (watching"],
			[900, " Stop."],
		],
		[
			[0, " (noi"],
			[600, " Stop."],
			[900, " (more"],
		],
		// The same transcript, as far as its text can tell.
		[
			[0, " (the bus"],
			[600, " stop."],
		],
		[
			[0, " [no"],
			[200, "i"],
			[400, " St"],
			[700, "op."],
		],
		[
			[0, " *snee"],
			[400, "ze St"],
			[700, "op"],
			[800, "."],
		],
	] satisfies [number, string][][])
		for (const onset of ["none", "prior"] as const) {
			const { writes, settledAt } = await pendingStep(pieces, { onset });
			expect([pieces, onset, writes]).toEqual([pieces, onset, []]);
			expect(settledAt).toBeDefined();
		}
});

test("a note that closes or goes on does not cancel the step", async () => {
	for (const [sent, pieces] of [
		[
			900,
			[
				[0, " [noi"],
				[600, " Stop."],
				[900, "]"],
			],
		],
		[1200, [[0, "Open Mail."]]],
		[600, []],
		// Closed noise asks for nothing.
		[600, [[0, "[wind blowing]"]]],
		[
			900,
			[
				[0, "(cough"],
				[900, ")"],
			],
		],
	] satisfies [number, [number, string][]][])
		expect([
			pieces,
			await pendingStep(pieces, { onset: "none", ready: 600 }),
		]).toEqual([pieces, { writes: [sent], settledAt: sent }]);
});

test("words in a note never closed cancel the step, however they arrive", async () => {
	for (const pieces of [
		[[0, "[noise no wait, the plum instead"]],
		[[0, "[click never mind"]],
		[[0, "(cough choose the apple"]],
		[[0, "*tap wähle die Birne"]],
		[[0, "[wind 雨声"]],
		[[0, "Type the word [noi Stop"]],
		[[0, " (please don't stop."]],
		[
			[0, " [noi"],
			[600, " Stop."],
			[900, " watching."],
		],
		[
			[0, "[wind"],
			[600, " Choose the apple"],
		],
		[
			[0, "(paper"],
			[600, " возьми грушу"],
		],
	] satisfies [number, string][][])
		for (const onset of ["none", "prior", "fresh"] as const)
			// A plan that is ready early, late or behind a card already open.
			for (const ready of [100, 700, 5000]) {
				const result = await pendingStep(pieces, {
					onset,
					ready,
					cancels: "abandonedNote",
				});
				expect([pieces, onset, ready, result.writes]).toEqual([
					pieces,
					onset,
					ready,
					[],
				]);
			}
});

test("a request or a disconnect does not get past words in an open note", async () => {
	for (const disconnect of [false, true]) {
		const { session, events, until } = controller();
		session.overhear("[click never mind", () => false);
		const request = session.delegate("unread");
		const hold = session.waitForStop();
		if (disconnect) session.disconnected();
		until(1200);
		// A lost channel takes no reply.
		expect(await request).toEqual(
			disconnect
				? { type: "ignore", reason: "late" }
				: { type: "cancelled", id: "unread" },
		);
		expect(await hold).toBe(false);
		expect(events).toEqual([{ type: "abandonedNote", revision: 1 }]);
	}
});

test("with nothing to cancel, a note never closed leaves the reply shown", () => {
	for (const [pieces, disconnect] of [
		[["[door slams shut"], false],
		[["(a heavy lorry rumbling slowly past the open window for a long while"]],
		[["*kettle", " hissing and then clicking off"], false],
		[["♪ [choir", " singing"], true],
	] as [string[], boolean?][]) {
		const { session, events, until } = controller(() => false);
		for (const piece of pieces)
			session.livePiece(piece, () => false, session.hear);
		if (disconnect) session.disconnected();
		until(2200);
		expect([pieces, events, session.say("Which one?")?.text]).toEqual([
			pieces,
			[],
			"Which one?",
		]);
	}
});

test("a note never closed still cancels words or a request not yet run", async () => {
	// Words before the note are heard and not handed off.
	const heard = controller(() => false);
	heard.session.livePiece(
		"Choose the pear [cough",
		() => false,
		heard.session.hear,
	);
	heard.until(2200);
	expect(heard.events).toEqual([{ type: "abandonedNote", revision: 1 }]);
	expect(await heard.session.delegate("pear")).toEqual({
		type: "cancelled",
		id: "pear",
	});

	// The request for the note's words comes only after the note ran out.
	const late = controller(() => false);
	const { session, events, until } = late;
	session.livePiece("(choose the pear", () => false, session.hear);
	until(8000);
	expect(events).toEqual([]);
	expect(await session.delegate("late")).toEqual({
		type: "cancelled",
		id: "late",
	});
	expect(events).toEqual([{ type: "abandonedNote", revision: 1 }]);
	// Asked again, it runs.
	session.newTurn(true);
	session.interrupt("speech-onset");
	session.followSpeech();
	session.livePiece("Choose the pear", () => false, session.hear);
	expect(await session.delegate("again")).toEqual({
		type: "turn",
		id: "again",
		words: "Choose the pear",
	});

	// Neither a typed request nor a started task is the dropped note's to cancel.
	for (const typed of [true, false]) {
		let busy = false;
		const after = controller(() => busy);
		after.session.livePiece("[door", () => false, after.session.hear);
		after.until(2200);
		if (typed) after.session.interrupt("typed-correction");
		else busy = true;
		expect(await after.session.delegate("stray")).toEqual({
			type: "unasked",
			id: "stray",
		});
		expect(after.events).toEqual([]);
	}

	// New words after a dropped note are the next request, not the note's.
	const retried = controller(() => false);
	retried.session.livePiece("[door", () => false, retried.session.hear);
	retried.until(2200);
	retried.session.livePiece("Open Mail", () => false, retried.session.hear);
	expect(await retried.session.delegate("mail")).toEqual({
		type: "turn",
		id: "mail",
		words: "Open Mail",
	});
	expect(retried.events).toEqual([]);
});

test("words held after a second onset are cancelled only if something waits", async () => {
	for (const [busy, asked, cancels] of [
		[false, false, false],
		[false, true, true],
		[true, false, true],
	] as const) {
		const { session, events, until } = controller(() => busy);
		session.livePiece("[wind", () => false, session.hear);
		session.onset(() => {}, false);
		session.livePiece(" hissing", () => false, session.hear);
		const request = asked ? session.delegate("held") : undefined;
		until(8000);
		expect([busy, asked, events.length > 0]).toEqual([busy, asked, cancels]);
		if (request)
			expect(await request).toEqual({ type: "cancelled", id: "held" });
	}
});

test("disconnect and a held Allow do not release a step after a Stop in doubt", async () => {
	for (const disconnect of [true, false]) {
		const { session, events, until } = controller();
		session.hear("Open Notes");
		session.delegate("notes");
		const revision = session.running();
		session.takeover(revision, "manual");
		const pause = session.pause!;
		session.overhear(" [noi", () => false);
		session.overhear(" Stop.", () => false);
		let continued = 0;
		const resumed = session.resume(
			() => undefined,
			async () => {
				continued++;
				return true;
			},
		);
		await Promise.resolve(); // The Continue request is already waiting on the note.
		if (disconnect) session.disconnected();
		else until(1200);
		expect(await resumed).toBe("stale");
		expect(await pause.promise).toBe(false);
		expect(session.takeover(revision, "manual")).toEqual({ type: "ignore" });
		expect(session.takeover(session.revision, "expired")).toEqual({
			type: "ignore",
		});
		expect(continued).toBe(0);
		expect(events).toEqual([{ type: "stopInDoubt", revision: revision + 1 }]);
	}
});

test("a late delegation is cancelled once and a closed note still allows a request", async () => {
	for (const closed of [false, true]) {
		const { session, events, until } = controller();
		// The transcript is buffered, with no local onset and no planner yet.
		session.hear("Open Notes");
		session.overhear("[noi", () => false);
		until(600);
		session.overhear(" Stop.", () => false);
		until(840);
		const delegation = session.delegate("notes");
		expect(delegation).toBeInstanceOf(Promise);
		if (closed) session.overhear("]", () => false);
		else {
			until(1799);
			expect(events).toEqual([]);
			until(1800);
		}
		expect(await delegation).toEqual(
			closed
				? { type: "turn", id: "notes", words: "Open Notes" }
				: { type: "cancelled", id: "notes" },
		);
		expect(session.delegate("notes")).toEqual({
			type: "ignore",
			reason: "duplicate",
		});
		if (closed) continue;
		until(2200);
		expect(session.delegate("late")).toEqual({ type: "cancelled", id: "late" });
		expect(session.hear("more stale words")).toBe("ignore");
		expect(session.heard).toBe("");
		expect(events).toEqual([{ type: "stopInDoubt", revision: 1 }]);
	}
});

test("mute blocks voice and a typed override replaces a held or cancelled step", () => {
	for (const ranOut of [false, true]) {
		const { session, events, until } = controller();
		session.hear("Open Notes");
		session.delegate("notes");
		const old = session.running();
		session.overhear("[noi", () => false);
		until(600);
		session.overhear(" Stop.", () => false);
		expect(session.waitForStop()).toBeDefined();
		if (ranOut) {
			until(1800);
			expect(session.current(old, true)).toBe(false);
		}

		// The renderer ends the sentence and interrupts when muting.
		session.endSentence();
		session.muted = true;
		session.resetSpeech();
		session.interrupt("mute");
		expect(session.listening()).toBe(false);
		session.overhear("Stop.", () => false);
		session.interrupt("typed-correction");
		const typed = session.corrected();
		session.resetSpeech();
		session.followSpeech();
		until(6000);
		expect(session.waitForStop()).toBeUndefined();
		expect(session.current(old, true)).toBe(false);
		expect(session.current(typed)).toBe(false);
		expect(session.current(typed, true)).toBe(true);
		expect(events).toEqual(
			ranOut ? [{ type: "stopInDoubt", revision: old + 1 }] : [],
		);
	}
});

test("a note split over two pieces is not speech", () => {
	const { session } = controller();
	let turns = 0;
	session.onset(() => turns++, true);
	for (const piece of ["[noi", "se]"]) {
		expect(session.confirmOnset(piece)).toBe(false);
		session.overhear(piece, () => false);
		expect(session.hear(piece)).toBe("ignore");
	}
	expect(session.confirmOnset(" Open Mail")).toBe(true);
	expect(turns).toBe(1);
});

test("an onset before the hold ends survives a transcript on either side of expiry", async () => {
	for (const at of [1799, 1800, 1801, 1967]) {
		const { session, events, until } = controller();
		const turn = () => {
			session.newTurn(true);
			session.interrupt("speech-onset");
			session.followSpeech();
		};
		session.hear("Choose the pear");
		session.overhear("[noi", () => false);
		until(600);
		session.overhear(" Stop.", () => false);
		const old = session.delegate("old");
		until(1771);
		session.onset(turn, false);
		expect(events).toEqual([]);
		until(at);
		session.livePiece("Choose the apple", () => false, session.hear);
		const fresh = session.delegate("new");
		// Words held just before the expiry wait one more quiet gap.
		until(3000);
		expect(await old).toEqual({ type: "cancelled", id: "old" });
		expect(events).toEqual([{ type: "stopInDoubt", revision: 1 }]);
		// Words that arrive before the expiry may still be inside the note.
		expect(await fresh).toEqual(
			at < 1800
				? { type: "cancelled", id: "new" }
				: { type: "turn", id: "new", words: "Choose the apple" },
		);
	}
});

test("split note fragments never reach the request or become a spoken Stop", () => {
	for (const [first, pieces, fresh, expected, said] of [
		["[noi", [" Stop.", " Choose the apple"], false, ["stopInDoubt"], ""],
		["[noi Stop.", ["]"], true, [], ""],
		["[room", [" noise]"], true, [], ""],
		["[room", [" noise", "]"], true, [], ""],
		["[BLANK", ["_AUD", "IO]"], true, [], ""],
		["*paper", [" rust", "ling* Open Mail."], true, [], " Open Mail."],
		[
			"Type the word [noi",
			[" stop."],
			true,
			["abandonedNote"],
			"Type the word ",
		],
		["Stop (watching", [" the music"], true, [], "Stop "],
		["[noi", [" Stop."], true, ["stopInDoubt"], ""],
	] as const) {
		const { session, events, until } = controller();
		let started = 0;
		let accepted = "";
		const onset = () => session.onset(() => started++, true);
		const hear = (piece: string) => {
			session.livePiece(
				piece,
				() => false,
				(text) => (accepted += text),
			);
		};
		onset();
		hear(first);
		started = 0;
		until(600);
		if (fresh) onset();
		for (const [index, piece] of pieces.entries()) {
			until(620 + index * 200);
			hear(piece);
		}
		until(4000);
		expect([
			first,
			pieces,
			events.map(({ type }) => type),
			started,
			accepted,
		]).toEqual([
			first,
			pieces,
			[...expected],
			said.startsWith(" Open") ? 1 : 0,
			said,
		]);
	}
});

/** A note is open, the mic hears a second onset, and more pieces arrive. */
function onsetInNote() {
	const harness = controller();
	const { session, events, until } = harness;
	const state = { started: 0, accepted: "", cancelledAt: -1 };
	let now = 0;
	const at = (time: number) => {
		while (now < time) {
			until(++now);
			if (events.length && state.cancelledAt < 0) state.cancelledAt = now;
		}
	};
	return {
		session,
		events,
		state,
		at,
		hear: (piece: string) =>
			session.livePiece(
				piece,
				() => false,
				(text) => {
					state.accepted += text;
					session.hear(text);
				},
			),
		onset: () =>
			session.onset(() => {
				state.started++;
				session.newTurn(true);
				session.interrupt("speech-onset");
				session.followSpeech();
			}, true),
	};
}

test("pieces of a slow split note restart its quiet timer after a second onset", () => {
	for (const [pieces, onsets] of [
		[["[wind", " blowing", " hard", "]"], [500]],
		// Other chunkings, a third onset and a later closer.
		[["[wi", "nd blo", "wing ha", "rd]"], [500]],
		[
			["(wind", " blowing", " hard", " outside", " now", ")"],
			[500, 1500],
		],
		[
			["*wind", " blowing", " hard*"],
			[500, 900],
		],
	] as const) {
		for (const gap of [300, 500, 600]) {
			const { events, state, at, hear, onset } = onsetInNote();
			onset();
			hear(pieces[0]);
			state.started = 0;
			const pending: number[] = [...onsets];
			for (const [index, piece] of pieces.slice(1).entries()) {
				const time = 700 + index * gap;
				while (pending.length && pending[0]! < time) {
					at(pending.shift()!);
					onset();
				}
				at(time);
				hear(piece);
			}
			at(9000);
			expect([pieces, gap, events, state.started, state.accepted]).toEqual([
				pieces,
				gap,
				[],
				0,
				"",
			]);
		}
	}
});

test("words held for a note never closed cancel the step and plan nothing", async () => {
	for (const pieces of [
		[[700, " blowing"]],
		[
			[700, " pat"],
			[1600, "ter"],
			[2500, " drip"],
			[3300, "ping"],
			[4100, "]"],
		],
	] satisfies [number, string][][]) {
		const { session, events, state, at, hear, onset } = onsetInNote();
		onset();
		hear("[rain");
		at(500);
		onset();
		state.started = 0;
		at(pieces[0]![0]);
		hear(pieces[0]![1]);
		const delegation = session.delegate("sound");
		for (const [time, piece] of pieces.slice(1)) {
			at(time);
			hear(piece);
		}
		at(9000);
		expect([events, state.started, state.accepted]).toEqual([
			[{ type: "abandonedNote", revision: 1 }],
			0,
			"",
		]);
		expect(await delegation).toEqual({ type: "cancelled", id: "sound" });
		expect(session.waitForStop()).toBeUndefined();
	}
});

test("a Stop held inside a note waits from when it was heard", () => {
	for (const [first, then] of [
		[700, undefined],
		[1000, undefined],
		[700, 3000],
	] as const) {
		const { events, at, hear, onset } = onsetInNote();
		onset();
		hear("[wind");
		at(500);
		onset();
		if (then) {
			at(first);
			hear(" blowing");
			at(1800);
			hear(" and");
		}
		const spoken = then ?? first;
		at(spoken);
		hear(" Stop");
		at(spoken + 2999);
		expect(events.map(({ type }) => type)).not.toContain("spokenStop");
		at(spoken + 3000);
		expect(events.map(({ type }) => type)).toContain("spokenStop");
	}
});

test("a note never closed after a second onset gives way within a bound", async () => {
	// Fresh words end the old step one quiet gap later.
	for (const spoken of [1000, 1770]) {
		const { state, at, hear, onset } = onsetInNote();
		onset();
		hear("[wind");
		at(500);
		onset();
		at(700);
		hear(" blowing");
		at(spoken);
		hear(" Choose the");
		// A breath must not drop the start of the sentence.
		onset();
		hear(" apple");
		at(9000);
		expect([state.cancelledAt, state.accepted]).toEqual([spoken + 1200, ""]);
	}
	// Words that never pause cannot hold the old step for ever.
	const { session, state, at, hear, onset } = onsetInNote();
	onset();
	hear("[wind");
	at(500);
	onset();
	at(700);
	hear(" Choose");
	const request = session.delegate("long");
	for (let time = 1200; time <= 6000; time += 500) {
		at(time);
		hear(" and on");
	}
	expect(state.cancelledAt).toBe(3700);
	expect(await request).toEqual({ type: "cancelled", id: "long" });
});

test("letters, script and language do not decide what held words are", () => {
	for (const [held, stops] of [
		[" choose the apple", false],
		[" Choose the apple", false],
		[" actually, the pear", false],
		[" wähle die Birne", false],
		[" Rauschen", false],
		[" 3 fans", false],
		[" 雨声", false],
		[" stop watching", false],
		[" please don't stop", false],
		[" Blowing Stop", true],
		[" 雨声 stop", true],
	] as const) {
		for (const onsets of [1, 2]) {
			const { session, events, state, at, hear, onset } = onsetInNote();
			onset();
			hear("[wind");
			if (onsets === 2) {
				at(500);
				onset();
			}
			state.started = 0;
			at(700);
			hear(held);
			at(9000);
			expect([held, events.map(({ type }) => type), state.accepted]).toEqual([
				held,
				stops ? ["abandonedNote", "spokenStop"] : ["abandonedNote"],
				stops ? held.slice(held.search(/stop/i)) : "",
			]);
			if (stops) continue;
			// Asked again after a fresh onset, the same words are planned.
			onset();
			hear("Choose the apple");
			expect(session.delegate("again")).toEqual({
				type: "turn",
				id: "again",
				words: "Choose the apple",
			});
		}
	}
});

test("idle split noise and its delegation cannot spill into a later live request", async () => {
	const { session, events, until } = controller();
	const hear = (text: string) =>
		session.livePiece(text, () => false, session.hear);
	hear("(paper");
	until(540);
	session.onset(() => session.newTurn(true), false);
	hear(" rustling");
	const noise = session.delegate("noise");
	expect(session.delegate("noise")).toEqual({
		type: "ignore",
		reason: "duplicate",
	});
	until(890);
	hear(")");
	expect(await noise).toEqual({ type: "ignore", reason: "late" });
	until(9890);
	session.onset(() => session.newTurn(true), false);
	hear("Open Calendar.");
	expect(session.delegate("calendar")).toEqual({
		type: "turn",
		id: "calendar",
		words: "Open Calendar.",
	});
	expect(events).toEqual([]);
});

test("explicit Stop drops buffered speech and its delegation immediately", async () => {
	const { session, events, until } = controller();
	const hear = (text: string) =>
		session.livePiece(text, () => false, session.hear);
	hear("[radio");
	until(500);
	session.onset(() => session.newTurn(true), true);
	hear(" murmuring");
	const request = session.delegate("pending");
	const hold = session.waitForStop();
	expect(session.stop()).toBe(true);
	expect(await hold).toBe(false);
	expect(await request).toEqual({ type: "ignore", reason: "late" });
	until(4000);
	expect(session.heard).toBe("");
	expect(events).toEqual([]);
});

test("words from a note closed after expiry do not carry into a new onset", () => {
	const { session, until } = controller();
	const hear = (text: string) =>
		session.livePiece(text, () => false, session.hear);
	const onset = () =>
		session.onset(() => {
			session.newTurn(true);
			session.interrupt("speech-onset");
			session.followSpeech();
		}, false);
	hear("[air");
	until(500);
	onset();
	hear(" rushing");
	until(1800);
	hear("]");
	onset();
	hear("Open Maps.");
	expect(session.delegate("maps")).toEqual({
		type: "turn",
		id: "maps",
		words: "Open Maps.",
	});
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

test("only a closed idle call-off is left out of the next request", () => {
	for (const [first, request] of [
		["No.", "until it opens"],
		["Wait", "Wait until it opens"],
		["Wait…", "Wait… until it opens"],
	] as const) {
		const { session, events, until } = controller(false);
		const hear = (words: string) =>
			session.livePiece(
				words,
				() => false,
				(said) => session.hear(said),
			);
		hear(first);
		until(4000);
		hear(" until it opens");
		expect(session.delegate("a")).toMatchObject({ words: request });
		expect(events).toEqual([]);
	}
});

// Each of these lets an earlier request run, or drops one that still stands.
test("words that may take a request back hold it; the rest goes with it", async () => {
	const after = async (...later: string[]) => {
		const { session, events, elapse } = controller(false);
		const quiet = () => false;
		const heard = (words: string) => {
			session.overhear(words, quiet);
			session.hear(words);
		};
		heard("Open the notes.");
		elapse();
		for (const words of later) {
			session.newTurn(true);
			heard(" " + words);
		}
		const handoff = session.delegate("a");
		while (elapse() !== undefined);
		return { told: await handoff, events: events.map(({ type }) => type) };
	};
	const held = {
		told: { type: "cancelled", id: "a", unsure: true },
		events: ["unsureCancel"],
	};
	for (const words of [
		"Ah, scrap all of it.",
		"Besser doch nicht.",
		"I changed my mind.",
		"Don't bother, thanks.",
		"Um, chuck it all.",
		"Kommando zurück.",
		"Lass gut sein.",
		"Wrong.",
		"Too late.",
		"Hold your horses.",
		"Bin that.",
		"Take that back.",
		"Abort mission.",
		"Forget I said anything.",
		"Pretend I didn't say that.",
		"Oops, wrong one.",
		"Hang on, no.",
		"Schon gut.",
		"Ach, egal.",
		"Lass mal stecken.",
		"Zurück auf Anfang.",
		"Das war falsch.",
		"Actually, pull the whole request back, please.",
		"Wait, that was incorrect.",
		"Ach, lass es doch einfach stecken.",
		"Zurück zum Beginn.",
		"Disregard what we just requested.",
	])
		expect({ words, ...(await after(words)) }).toMatchObject({
			words,
			...held,
		});
	for (const words of [
		"Thank you so much.",
		"Yes, go ahead.",
		"Send it.",
		"The blue one, not that.",
		"Never mind that. Open the calendar.",
		"Type “scratch that”.",
		"Is that right?",
		"Sehr gut, danke.",
		"Ja, genau.",
		"That's perfect.",
		"Undo that.",
		"Roll the window back.",
		"Abort the file transfer.",
		"Hold your cursor there.",
		"Was that the wrong one?",
		"Wrong? Thanks.",
		"Type 'take that back'.",
		"Wrong one, choose the plum.",
	])
		expect({ words, ...(await after(words)) }).toEqual({
			words,
			told: { type: "turn", id: "a", words: "Open the notes. " + words },
			events: [],
		});
});

test("a delegation between pieces waits for either a retraction or an instruction", async () => {
	for (const [last, expected] of [
		[" that back.", { type: "cancelled", id: "a", unsure: true }],
		[
			" a screenshot.",
			{ type: "turn", id: "a", words: "Open the notes. Take a screenshot." },
		],
	] as const) {
		const { session, until } = controller(false);
		const hear = (words: string) => {
			session.overhear(words, () => false);
			session.hear(words);
		};
		hear("Open the notes.");
		until(1400);
		session.newTurn(true);
		hear(" Take");
		const delegation = session.delegate("a");
		expect(delegation).toBeInstanceOf(Promise);
		until(1700);
		hear(last);
		until(3000);
		expect(await delegation).toEqual(expected);
	}
});
