import { latestPictures, screenFrames } from "./mac-frames";
import { expect, test } from "bun:test";
import { screenPlanner } from "./mac-control";
import { type Glance, macGuard } from "./mac-picture";
import {
	macWatch,
	startsWatchRequest,
	waitsForTaskCompletion,
	waitForRegion,
	watchIntent,
	watchRequest,
	watchResult,
} from "./mac-watch";

const size = { width: 100, height: 50 };
/** A grey picture with a white part. */
function picture(from = 0, count = 0): Glance {
	const light = new Uint8Array(size.width * size.height).fill(100);
	light.fill(255, from, from + count);
	return { ...size, light };
}
const blank = picture();
const dialog = picture(1000, 600);
const statusRegion = { x: 0, y: 200, width: 200, height: 120 };

test("only fresh motion outside the toolbar keeps a key cycle running", () => {
	const frames = screenFrames();
	let stops = 0;
	const clear = frames.watchCycle(100, 2000, [statusRegion], () => stops++);
	frames.observe(blank, 110);
	frames.observe(picture(3000, 100), 2000);
	frames.observe(picture(3000, 100), 3900);
	expect(stops).toBe(0);
	const toolbar = picture(3000, 100);
	toolbar.light.fill(255, 1000, 1010);
	frames.observe(toolbar, 4300);
	frames.observe(dialog, 1900);
	frames.observe(blank, 4600);
	expect(stops).toBe(1);
	clear();
});

test("a planned wait skips idle and unrelated animation and replans from the first changed sample", async () => {
	const initial = "data:image/jpeg;base64,AA==";
	const wake = "data:image/jpeg;base64,AQ==";
	const calls: string[] = [];
	const plan = screenPlanner({
		cloud: async ({ frame }) => {
			calls.push(frame);
			return {
				step:
					frame === initial
						? {
								action: "wait",
								text: "Check the status",
								x: 0,
								y: 10,
								x2: 20,
								y2: 16,
							}
						: { action: "done", text: "Ready" },
				then: Promise.resolve([]),
			};
		},
	});
	const signal = new AbortController().signal;
	const context = {
		...size,
		task: "Check when the status changes",
		history: [],
		frame: initial,
	};
	const wait = await plan(context, signal);
	expect(wait).toEqual({
		message: "wait: Check the status",
		region: statusRegion,
	});
	if (!("region" in wait) || !wait.region) throw Error("Missing wait region");

	const samples = [blank, picture(1800, 200), dialog, blank];
	let read = 0;
	const end = await waitForRegion(blank, wait.region, {
		sample: () => {
			expect(calls).toEqual([initial]);
			return { frame: read === 2 ? wake : initial, glance: samples[read++]! };
		},
		focused: async () => true,
		signal,
		deadline: Date.now() + 3000,
	});
	expect(read).toBe(3);
	expect(end).toEqual({ type: "changed", frame: wake });
	if (end.type === "changed") {
		expect(await plan({ ...context, frame: end.frame }, signal)).toEqual({
			message: "done: Ready",
		});
	}
	expect(calls).toEqual([initial, wake]);
});

test("a regional wait expires without waking on idle or unrelated frames", async () => {
	let reads = 0;
	const end = await waitForRegion(blank, statusRegion, {
		sample: () => ({
			frame: undefined,
			glance: reads++ % 2 ? picture(1800, 200) : blank,
		}),
		focused: async () => true,
		signal: new AbortController().signal,
		deadline: Date.now() + 650,
	});
	expect(end).toEqual({ type: "time" });
	expect(reads).toBeGreaterThan(1);
});

test("a regional wait coalesces motion and wakes when the spinner stops on the original picture", async () => {
	const phases = [picture(1000, 1), picture(1001, 1)];
	let reads = 0;
	const end = await waitForRegion(blank, statusRegion, {
		sample: () => {
			const glance = phases[reads++] ?? blank;
			return { frame: glance, glance };
		},
		focused: async () => true,
		signal: new AbortController().signal,
		deadline: Date.now() + 3_000,
	});
	expect(end).toEqual({ type: "changed", frame: blank });
	expect(reads).toBeGreaterThan(phases.length + 1);
});

test("a one-sample status change wakes through nearby motion", async () => {
	const status = picture(1002, 1);
	status.light[1010] = 255;
	const phases = [picture(1000, 1), picture(1001, 1), status];
	let reads = 0;
	const end = await waitForRegion(blank, statusRegion, {
		sample: () => {
			const glance = phases[reads++] ?? blank;
			return { frame: glance, glance };
		},
		focused: async () => true,
		signal: new AbortController().signal,
		deadline: Date.now() + 3_000,
	});
	expect(end).toEqual({ type: "changed", frame: status });
	expect(reads).toBe(phases.length);
});

test("Stop interrupts a regional wait while it is checking a change", async () => {
	const stop = new AbortController();
	const end = await waitForRegion(blank, statusRegion, {
		sample: () => {
			queueMicrotask(() => stop.abort());
			return { frame: dialog, glance: dialog };
		},
		focused: async () => true,
		signal: stop.signal,
		deadline: Date.now() + 3_000,
	});
	expect(end).toEqual({ type: "stopped" });
});

test("a regional wait cannot wake after focus changes or speech or Stop interrupts a focus check", async () => {
	const stop = new AbortController();
	const sample = () => {
		throw Error("Sampled after cancellation");
	};
	const input = { sample, signal: stop.signal, deadline: Date.now() + 3000 };
	expect(
		await waitForRegion(blank, statusRegion, {
			...input,
			focused: async () => false,
		}),
	).toEqual({ type: "focus" });
	const waiting = waitForRegion(blank, statusRegion, {
		...input,
		focused: () => new Promise(() => {}),
	});
	stop.abort();
	expect(await waiting).toEqual({ type: "stopped" });
});

/** Runs a watch on a clock that jumps. Times are in seconds, including fractions. */
async function watch(
	at: (second: number) => Glance | undefined,
	answer: (second: number) => string | undefined,
	stopAt = Infinity,
) {
	let time = 0;
	const looks: number[] = [];
	const lines: string[] = [];
	const second = () => time / 1000;
	const watching = macWatch({
		until: "the export is done",
		glance: () => at(second()),
		picture: () => "frame",
		look: async () => {
			looks.push(second());
			const said = answer(second());
			if (said === undefined) throw Error("offline");
			return said;
		},
		show: (line) => lines.push(line),
		now: () => time,
		wait: async (ms) => {
			time += ms;
			if (second() >= stopAt) watching.stop();
		},
	});
	const end = await watching.ended;
	return { end, looks, lines, second: second() };
}

test("asks once, then only after the picture changed", async () => {
	const { end, looks } = await watch(
		(second) => (second < 600 ? blank : dialog),
		(second) => (second < 600 ? "wait: 40 %" : "done: The export is finished."),
	);
	expect(end).toEqual({ type: "seen", text: "The export is finished." });
	expect(looks).toEqual([0, 600.25]);
});

test("checks a small change visible for less than a second without waking on capture noise", async () => {
	const darker = picture();
	darker.light.fill(92);
	const lighter = picture();
	lighter.light.fill(108);
	const glyph = picture();
	glyph.light[62] = 170;
	glyph.light[162] = 170;
	const target = (second: number) => second >= 2.13 && second < 2.73;
	const { end, looks } = await watch(
		(second) => {
			if (target(second)) return glyph;
			return Math.floor(second * 2) % 2 ? lighter : darker;
		},
		(second) => (target(second) ? "done: Found it." : "wait: no"),
	);
	expect(end).toEqual({ type: "seen", text: "Found it." });
	expect(looks).toEqual([0, 2.5]);
});

test("something that blinks or never rests does not use up questions", async () => {
	const blinking = await watch(
		(second) => (Math.floor(second * 2) % 2 ? blank : picture(20, 6)),
		() => "wait: still running",
	);
	expect(blinking.end.type).toBe("time");
	expect(blinking.looks).toEqual([0]);
	const flashing = await watch(
		(second) => (second >= 0.25 && second < 0.5 ? dialog : blank),
		() => "wait: still running",
		2,
	);
	expect(flashing.looks).toEqual([0]);
	const video = await watch(
		(second) => picture(second * 8, 900),
		() => "wait: still running",
	);
	expect(video.end.type).toBe("time");
	expect(video.looks.length).toBeLessThanOrEqual(66);
	// Small changes all the time still leave a question for the dialog.
	const counting = await watch(
		(second) => (second < 300 ? picture(second * 7, 6) : dialog),
		(second) => (second < 300 ? "wait: counting" : "done: Finished."),
	);
	expect(counting.second).toBeLessThanOrEqual(302);
});

test("waits for a hidden window and can be stopped at any time", async () => {
	const hidden = await watch(
		(second) => (second < 100 ? undefined : dialog),
		() => "wait: no",
		200,
	);
	expect(hidden.looks).toEqual([100]);
	expect(hidden.lines[0]).toBe("Waiting to see the shared window again");
	expect(hidden.lines[1]).toStartWith("Watching for: the export is done");
	expect(hidden.end).toEqual({ type: "stopped" });
	expect(hidden.second).toBeLessThanOrEqual(201);
});

test("ends plainly when the screen cannot show it or cannot be checked", async () => {
	const never = await watch(
		() => blank,
		() => "blocked: Nobody can see that here.",
	);
	expect(watchResult(never.end, "x")).toBe("Nobody can see that here.");
	const offline = await watch(
		() => blank,
		() => undefined,
	);
	expect(offline.end.type).toBe("failed");
	expect(offline.looks.length).toBe(3);
	// An action in the answer is not carried out and ends nothing.
	const action = await watch(
		() => blank,
		() => "",
		10,
	);
	expect(action.end.type).toBe("stopped");
});

test("understands who waits for what", () => {
	const until = (text: string) => watchRequest(text);
	expect(until("Tell me when the export is done.")).toEqual({
		until: "the export is done",
		then: "tell",
	});
	expect(until("Stop when the page has loaded")).toEqual({
		until: "the page has loaded",
		then: "stop",
	});
	expect(until("When the download has finished, open it")).toEqual({
		until: "the download has finished",
		then: { task: "open it" },
	});
	expect(until("When the build is green, tell me")?.then).toBe("tell");
	expect(until("Sag mir Bescheid, wenn der Export fertig ist.")).toEqual({
		until: "der Export fertig ist",
		then: "tell",
	});
	expect(
		until("Warte, bis die Seite geladen ist, dann scrolle nach unten"),
	).toEqual({
		until: "die Seite geladen ist",
		then: { task: "scrolle nach unten" },
	});
	// Openers go; what is waited for or written stays whole.
	expect(
		until("No, Hey Tedix, please tell me when it says no, thanks."),
	).toEqual({ until: "it says no, thanks", then: "tell" });
	for (const task of [
		"type No, thank you",
		"reply No, thanks",
		"type Sorry, Tedix",
		"type Yes, please",
		"type “No, thanks”",
		"書いて、ありがとう",
	])
		expect(until(`When the pear appears, ${task}.`)).toEqual({
			until: "the pear appears",
			then: { task },
		});
	expect(until("Wenn die Birne erscheint, schreibe Nein, danke.")).toEqual({
		until: "die Birne erscheint",
		then: { task: "schreibe Nein, danke" },
	});
	// Politeness still does not turn telling or stopping into a task.
	expect(until("When the build is green, tell me, thanks.")?.then).toBe("tell");
	expect(until("When the build is green, stop, please.")?.then).toBe("stop");
	expect(
		until("When the build is green, tell me, thank you very much?")?.then,
	).toBe("tell");
	// A name or a quoted word is still something to wait for or to write.
	expect(until("Tell me when the title is Tedix")?.then).toBe("tell");
	expect(until("Sag mir Bescheid, wenn das fertig ist")?.then).toBe("tell");
	expect(until("Sag mir Bescheid, wenn das FERTIG ist")?.then).toBe("tell");
	expect(until("Wait until the show starts, mute it")?.then).toEqual({
		task: "mute it",
	});
	expect(until("When the pear appears, “please”.")?.then).toEqual({
		task: "“please”",
	});
	// Quoted labels and explicit condition introducers settle the ambiguity.
	for (const name of [
		"“Are you sure?” appears",
		"“Did Not Finish” shows",
		"“Are we there, yet?” goes away",
		"is-ready turns true",
		"are-you-sure pops up",
	]) {
		expect(until(`When ${name}, click it.`)).toEqual({
			until: name,
			then: { task: "click it" },
		});
		expect(until(`Tell me when ${name}, please.`)?.then).toBe("tell");
	}
	expect(until("Once Was Successful wird angezeigt, do it.")).toEqual({
		until: "Was Successful wird angezeigt",
		then: { task: "do it" },
	});
	for (const condition of [
		"are you sure angezeigt wird",
		"did not finish zu sehen ist",
		"are you sure verschwindet",
		"„Ist das so?“ sichtbar wird",
		"“kommt es an” eingeblendet wird",
		"die Pause ist",
	]) {
		expect(until(`Wenn ${condition}, klicke auf die Birne.`)).toEqual({
			until: condition,
			then: { task: "klicke auf die Birne" },
		});
		expect(until(`Sag mir Bescheid, wenn ${condition}.`)?.then).toBe("tell");
	}
	for (const other of [
		"When is lunch, please.",
		"When do we eat, please.",
		"When are the shows, do you know?",
		"When Is The Meeting, do you know?",
		"Tell me when Is The Meeting, please.",
		"When are tonight's shows, do you know?",
		"When are all shows, do you know?",
		"When are the notices shown, do you know?",
		"When are the turns green, do you know?",
		"When did the cinema add new shows, do you know?",
		"When will rehearsals start, do you know?",
		"When did the show start, do you know?",
		"Tell me when the meeting is",
		"Tell me when the meeting is, please.",
		"Tell me when the meeting starts, thank you.",
		"Tell me when the meeting is, please?",
		"Tell me when is the meeting?!",
		"When is the meeting, please.",
		"When is the meeting, please?",
		"When does the meeting start, do you know?",
		"When you get a chance, please.",
		"When you get a chance ; pretty please?!",
		"When the meeting is over, thanks.",
		"When the pear appears, thank you.",
		"Wenn du Zeit hast, bitte.",
		"Wenn du kurz Zeit hast, bitte schön, danke!",
		"Hey Tedix, when you can, please and thank you, Tedix.",
		"Sag mir, wann das Meeting ist, bitte.",
		"Sag mir Bescheid, wann die nächste Vorstellung ist.",
		"When is lunch, do you know?",
		"Tell me what this says",
		"Stop",
		"Open the export folder",
		"Scroll down",
	])
		expect(until(other)).toBeUndefined();
});

test("leaves ambiguous labels for clarification and never takes a question tail as an action", () => {
	for (const clause of [
		"Are you sure is on screen",
		"Was this helpful shows",
		"is ready turns true",
		"Did Not Finish becomes visible",
		"Should I stay shows",
		"Could Be Better can be seen",
		"Can't Continue has disappeared",
	]) {
		expect(watchIntent(`When ${clause}, click the pear.`)).toBe("clarify");
		expect(watchIntent(`Tell me when ${clause}.`)).toBe("clarify");
	}
	for (const inquiry of [
		"When might the ferry leave, do you know?",
		"When exactly is the dentist, do you know",
		"When exactly is the dentist, any idea?",
		"When is the day the plumber shows up, do you know?",
		"When on earth will the address appear, can anyone answer?",
		"When isn't the booth staffed, who can tell me?",
		"When could the forecast change, does the screen say?",
		"When might the ferry leave",
		"Tell me when might the ferry leave?",
		"Wenn ist das Meeting, weisst du das?",
		"Wenn kommt der Bus, weißt du das?",
	])
		expect(watchIntent(inquiry)).toBe("question");
	expect(watchIntent("Tell me when might the ferry leave.")).toBe("clarify");
	expect(watchIntent("Wenn ist das Meeting, öffne es.")).toBe("clarify");
	expect(watchIntent("Open the export folder")).toBeUndefined();
	expect(startsWatchRequest("Please tell me when")).toBe(true);
	expect(startsWatchRequest("As soon as the export")).toBe(true);
});

test("keeps whole labels and fails closed when single-quote boundaries disagree", () => {
	for (const label of [
		"‘L’équipe n’a pas répondu, réessayez’",
		"'L'équipe n'a pas répondu, réessayez'",
		"„Álvaro’s Prüfung, noch nicht fertig“",
		"«L'écran charge, patientez»",
		"「読み込み中, しばらくお待ちください」",
	]) {
		const until = `${label} appears`;
		expect(watchRequest(`When ${until}, click the pear`)).toEqual({
			until,
			then: { task: "click the pear" },
		});
	}
	for (const text of [
		"When ‘Don’t worry, we saved it appears, click the pear",
		"When 'The dogs' bowls, now full' are visible, click the pear",
		"When «L’écran charge, patientez” appears, click the pear",
	])
		expect(watchIntent(text)).toBe("clarify");
	expect(
		watchRequest("When the dogs' bowls are full, click the pear")?.until,
	).toBe("the dogs' bowls are full");
});

test("reads polite conditional requests without guessing where undelimited speech splits", () => {
	for (const task of [
		"could you click the pear?",
		"will you click the pear please",
		"click the pear, would you?",
		"click the pear, okay?",
	]) {
		expect(watchRequest(`When the spinner is gone, ${task}`)).toEqual({
			until: "the spinner is gone",
			then: { task },
		});
	}
	expect(
		watchRequest(
			"Wait until the spinner is gone then could you click the pear",
		),
	).toEqual({
		until: "the spinner is gone",
		then: { task: "could you click the pear" },
	});
	expect(
		watchRequest("When the spinner is gone, tell me, will you?")?.then,
	).toBe("tell");
	for (const question of [
		"When the spinner is gone, can you see the pear?",
		"When the spinner is gone, can you tell me the time?",
		"When the spinner is gone, will you be able to see it?",
		"When the spinner is gone, could you click it or is it disabled?",
		"Wenn der Ladebalken weg ist, kannst du die Birne sehen",
		"When exactly does the show open",
	])
		expect(watchIntent(question)).toBe("question");
	for (const text of [
		"When the upload finishes click the pear",
		"Once the upload finishes click the pear",
		"After you finish the upload click the pear",
		"Wenn der Export fertig ist öffne das Ergebnis",
		"When the spinner is gone, could you?",
		"When the spinner is gone, could you actually read it?",
	])
		expect(watchIntent(text)).toBe("clarify");
	expect(
		waitsForTaskCompletion(
			watchRequest("When you're done, would you click the pear?")!,
		),
	).toBe(true);
	expect(
		waitsForTaskCompletion(
			watchRequest("When the download is done, would you click the pear?")!,
		),
	).toBe(false);
	expect(watchRequest("After you're done, click the pear")).toEqual({
		until: "you're done",
		then: { task: "click the pear" },
	});
	expect(watchRequest("After you finish the upload, click the pear")).toEqual({
		until: "you finish the upload",
		then: { task: "click the pear" },
	});
	expect(
		watchRequest("Nachdem du das abgeschlossen hast öffne das Menü"),
	).toEqual({
		until: "du das abgeschlossen hast",
		then: { task: "öffne das Menü" },
	});
});

test("keeps a condition with its own commas whole or asks, and never waits for its first part", () => {
	for (const [until, task] of [
		["the dialog, the blue one, appears", "click the pear"],
		["the download finishes, or fails", "click the pear, then press Enter"],
		[
			"the blue dialog, which is small, has loaded",
			"could you click the pear?",
		],
		["the folder, open or closed, appears", "open the menu, scroll down"],
		["the spinner stops, then starts", "refresh the page, then click the pear"],
		["the status, “Done, all good”, turns green", "type milk, eggs, and bread"],
		["it says yes, no, or maybe", "reply No, thanks"],
	] as const)
		for (const split of [", ", ", then ", " then "])
			expect(watchRequest(`When ${until}${split}${task}`)).toEqual({
				until,
				then: { task },
			});
	for (const until of [
		"der Dialog, der blaue, erscheint",
		"der Download fertig ist, oder fehlschlägt",
	])
		expect(watchRequest(`Wenn ${until}, klicke auf die Birne`)).toEqual({
			until,
			then: { task: "klicke auf die Birne" },
		});
	expect(
		watchRequest("Tell me when the dialog, the blue one, is visible"),
	).toEqual({
		until: "the dialog, the blue one, is visible",
		then: "tell",
	});
	for (const text of [
		// "bread" and "green" could be commands as well as more of the list.
		"When the list shows milk, bread and eggs, click the pear",
		"When it turns red, then green, click the pear",
		"When the blue button, select all, appears, click the pear",
		"When the menu shows copy, paste, and delete, click the pear",
		// The comma before the action is missing, or there is no action yet.
		"When the download finishes, or fails click the pear",
		"When the upload finishes click the pear, then press Enter",
		"When the list shows milk, bread and eggs",
		"Wait until the dialog, the blue one, appears",
	])
		expect(watchIntent(text)).toBe("clarify");
	// One step after another stays one task of a condition that is complete.
	expect(watchRequest("When it is done click the pear, then close it")).toEqual(
		{ until: "it is done", then: { task: "click the pear, then close it" } },
	);
});

test("drops a click when its place changed, and asks when it keeps changing", () => {
	/** Upright strokes, like letters. */
	const strokes = (every: number, bright = 0): Glance => ({
		...size,
		light: new Uint8Array(size.width * size.height).map(
			(_, i) => ((i % size.width) % every === 0 ? 40 : 160) + bright,
		),
	});
	const guard = macGuard(
		(canvas, { x }) => (canvas as never as Record<string, Glance>)[x]!,
	);
	const check = (at500: Glance, at900 = blank, places = [{ x: 500, y: 500 }]) =>
		guard.check(
			{ 500: strokes(5), 900: blank } as never,
			{ 500: at500, 900: at900 } as never,
			places,
		);
	expect(check(strokes(5), dialog)).toBe("same");
	expect(check(strokes(5, 60))).toBe("same");
	expect(check(strokes(7))).toBe("changed");
	expect(check(blank)).toBe("moving");
	expect(check(blank, blank, [])).toBe("same");
	expect(check(blank)).toBe("changed");
});

test("uses a settled response, ignores earlier frames and cancels a pending check", async () => {
	const frames = screenFrames();
	const action = {
		before: blank,
		own: [{ x: 0, y: 0, width: 1000, height: 100 }],
	};
	const response = frames.after(1000, action);
	frames.observe(dialog, 900);
	frames.observe(dialog, 1010);
	frames.observe(blank, 1050);
	frames.observe(dialog, 1090);
	frames.observe(dialog, 1150);
	expect(await Promise.race([response, "waiting"])).toBe("waiting");
	frames.observe(dialog, 1190);
	expect(await response).toBe(false);
	const still = frames.after(2000, action);
	frames.observe(picture(0, 100), 2010);
	frames.observe(blank, 2150);
	expect(await Promise.race([still, "waiting"])).toBe("waiting");
	frames.observe(blank, 2250);
	expect(await still).toBe(true);
	expect(frames.isFresh(2600)).toBe(false);
	const pending = frames.after(2600);
	frames.observe(blank, 2599);
	frames.stop();
	await expect(pending).rejects.toThrow("Interrupted");
});

test("a still screen is taken as still sooner once the stream has sent a picture", async () => {
	const elapsed = async (frames: ReturnType<typeof screenFrames>) => {
		const start = performance.now();
		expect(await frames.after(start)).toBe(false);
		return performance.now() - start;
	};
	const unseen = screenFrames();
	expect(await elapsed(unseen)).toBeGreaterThanOrEqual(900);
	const live = screenFrames();
	live.observe(blank, performance.now() - 5000);
	const quiet = await elapsed(live);
	expect(quiet).toBeGreaterThanOrEqual(250);
	expect(quiet).toBeLessThan(700);
	const moving = screenFrames();
	moving.observe(blank, performance.now() - 5000);
	const start = performance.now();
	const next = moving.after(start);
	moving.observe(dialog, start + 10);
	await next;
	expect(performance.now() - start).toBeLessThan(200);
});

test("goes on soon after a step's change is followed by a still screen, but not after a step that opens something", async () => {
	const own = [{ x: 0, y: 0, width: 1000, height: 100 }];
	const frames = screenFrames();
	const start = performance.now();
	const response = frames.after(start, { before: blank, own });
	frames.observe(dialog, start + 20);
	expect(await response).toBe(false);
	const took = performance.now() - start;
	expect(took).toBeGreaterThanOrEqual(150);
	expect(took).toBeLessThan(600);
	const opening = screenFrames();
	const from = performance.now();
	const wait = opening.after(from, { before: blank, own, opens: true });
	opening.observe(dialog, from + 20);
	const pause = new Promise((resolve) =>
		setTimeout(() => resolve("waiting"), 400),
	);
	expect(await Promise.race([wait, pause])).toBe("waiting");
	opening.observe(dialog, from + 800);
	expect(await wait).toBe(false);
});

test("a spinner counts as still while a step's own change and the rest of the screen do not", () => {
	// One lit point that moves on every 300 ms: each single point rests for
	// over a second, the small area it turns in never does.
	const spin = (at: number, typed = false): Glance => {
		const next = picture();
		const place = Math.floor(at / 300) % 6;
		next.light.fill(255, place, place + 1);
		// What an earlier step wrote, once, a second before the next one.
		if (typed) next.light.fill(255, 2000, 2040);
		return next;
	};
	const frames = screenFrames();
	for (let at = 0; at < 3000; at += 50)
		frames.observe(spin(at, at >= 2000), at);
	const mask = frames.restless();
	expect(mask[0]).toBe(1);
	expect(mask[5]).toBe(1);
	expect(mask[2000]).toBe(0);
	expect(mask[3000]).toBe(0);
});

test("only decodes the newest queued JPEG and closes late images on stop", async () => {
	const decoded: number[] = [],
		shown: number[] = [],
		closed: number[] = [];
	const stream = latestPictures(
		async (bytes) => {
			const width = bytes[0]!;
			decoded.push(width);
			return {
				width,
				height: 1,
				close: () => {
					closed.push(width);
				},
			};
		},
		(image) => shown.push(image.width),
		() => {
			throw Error("unexpected failure");
		},
	);
	for (const n of [1, 2, 3]) stream.push(Uint8Array.of(n));
	stream.push(new Uint8Array());
	await Promise.resolve();
	await Promise.resolve();
	expect(decoded).toEqual([1, 3]);
	expect(shown).toEqual([3]);
	stream.push(Uint8Array.of(4));
	stream.stop();
	await Promise.resolve();
	expect(shown).toEqual([3]);
	expect(closed).toEqual([1, 3, 4]);
});

test("answers an inverted question that asks to be told, and arms no watch", () => {
	for (const question of [
		"When did the download finish, can you tell me?",
		"When is the next meeting, can you tell me?",
		"When does the shop open, could you tell me?",
		"When was this saved, can you tell me?",
		"When is the meeting, could you tell me please",
		"When will the parcel arrive, would you let me know",
		"When has the backup run, tell me, will you?",
		"When did the report go out, please tell me?",
	])
		expect(watchIntent(question)).toBe("question");
	expect(watchRequest("When the spinner is gone, can you tell me?")).toEqual({
		until: "the spinner is gone",
		then: "tell",
	});
	// Nothing marks these as a question rather than a label to wait for.
	for (const unclear of [
		"When did the download finish, tell me.",
		"When did the download finish, can you stop?",
		"When did the download finish, can you click the pear?",
		"Wenn ist der Download fertig, kannst du mir Bescheid sagen?",
	])
		expect(watchIntent(unclear)).toBe("clarify");
});
