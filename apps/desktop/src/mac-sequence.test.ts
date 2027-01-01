import { ScreenContextSchema } from "@tedix/api-contract/schemas/mac-control";
import { screenRequest } from "@tedix/api-contract/utils/mac-control";
import { expect, test } from "bun:test";
import { parseAction, screenPlanner } from "./mac-control";
import {
	acceptsControl,
	buttonScope,
	arrived,
	arrivedForTurn,
	deliveryWindow,
	followUps,
	switchAttempts,
	nextInSequence,
	patch,
	sameTarget,
	sameTargets,
	sequenceNow,
	waitForDelivery,
	type Sequence,
} from "./mac-sequence";

const act = (action: string, text = "", x = 0, y = 0) => ({
	action: parseAction({ action, text, x, y, x2: 0, y2: 0 })!,
	routineEdit: true,
});

test("only asked-for follow-ups are planned, and an invalid one ends the list", async () => {
	const inputs: Parameters<typeof screenRequest>[0][] = [];
	const firstTiming = { offsetMs: 280, expiryMs: 330 };
	const laterTiming = { offsetMs: 500, expiryMs: 550 };
	const plan = screenPlanner({
		cloud: async (input) => {
			inputs.push(ScreenContextSchema.parse(input));
			return {
				step: {
					routineEdit: true,
					action: "click",
					x: 120,
					y: 80,
					x2: 0,
					y2: 0,
					text: "Name",
					...(input.timedSteps ? { timing: firstTiming } : {}),
				},
				then: Promise.resolve([
					{
						routineEdit: true,
						action: "type",
						x: 9,
						y: 9,
						text: "Ada",
						copied: false,
						timing: laterTiming,
					},
					{ routineEdit: false, action: "click", x: 60, y: 40, text: "Save" },
					{ routineEdit: true, action: "click", x: 60, y: 40, text: "Allow" },
					{ routineEdit: true, action: "press", x: 0, y: 0, text: "tab" },
				]),
			};
		},
	});
	const signal = new AbortController().signal;
	const input = {
		task: "Enter Ada as the name",
		width: 240,
		height: 160,
		history: [],
		frame: "data:image/jpeg;base64,/9j/AQ==",
		capturedAt: 100,
	};
	const single = await plan(input, signal);
	expect("then" in single && (await single.then)).toEqual([]);
	const several = await plan(input, signal, false, false, undefined, true);
	expect(several).toMatchObject({ timing: firstTiming });
	expect("then" in several && (await several.then)).toEqual([
		{
			action: act("type", "Ada").action,
			routineEdit: true,
			copied: false,
			timing: laterTiming,
		},
		{ action: act("click", "Save", 250, 250).action, routineEdit: false },
	]);
	// Teaching points at one step for the person and never asks for more.
	await plan(input, signal, false, true, undefined, true);
	expect(inputs.map((one) => one.steps)).toEqual([undefined, true, undefined]);
	expect(inputs.map((one) => one.timedSteps)).toEqual([
		undefined,
		true,
		undefined,
	]);
	const formats = inputs.map(
		(one) => screenRequest(one).text.format.schema.required,
	);
	expect(formats.map((required) => required.includes("then"))).toEqual([
		false,
		true,
		false,
	]);
	// In parts, the first action has to close before the follow-ups start.
	const framed = screenRequest(inputs[1]!, undefined, true);
	const legacy = screenRequest(
		{ ...inputs[1]!, timedSteps: undefined },
		undefined,
		true,
	);
	expect(framed.instructions).toContain("offsetMs");
	expect(legacy.instructions).not.toContain("offsetMs");
	expect(JSON.stringify(framed.text.format.schema)).toContain('"timing"');
	expect(JSON.stringify(legacy.text.format.schema)).not.toContain('"timing"');
	expect(framed.stream).toBe(true);
	expect(Object.keys(framed.text.format.schema.properties)).toEqual([
		"step",
		"then",
	]);
	expect(screenRequest(inputs[0]!, undefined, true).text.format.schema).toEqual(
		screenRequest(inputs[0]!).text.format.schema,
	);
});

test("only one independent plain drag can follow another", () => {
	const drag = (x: number, y: number, x2: number, y2: number, text = "") => ({
		action: parseAction({ action: "drag", x, y, x2, y2, text })!,
		routineEdit: true,
	});
	const first = drag(100, 120, 400, 390).action;
	const next = drag(200, 510, 800, 550);
	expect(followUps(first, [next, next])).toEqual([next]);
	expect(followUps(first, [drag(200, 510, 200, 510)])).toEqual([]);
	expect(followUps(first, [drag(402, 395, 800, 550)])).toEqual([]);
	expect(followUps(first, [drag(200, 510, 800, 550, "cmd")])).toEqual([]);
	expect(followUps(first, [act("press", "tab")])).toEqual([]);
});

test("follow-ups stay short and end at anything but a plain click, text or key", () => {
	const click = act("click", "7", 100, 100);
	const four = [click, click, click, click];
	expect(followUps(click.action, [...four, ...four])).toHaveLength(7);
	expect(followUps(act("scroll").action, four)).toEqual([]);
	expect(followUps(act("click", "cmd", 5, 5).action, four)).toEqual([]);
	expect(
		followUps(click.action, [
			act("type", "a"),
			act("type", "b"),
			act("press", "tab"),
		]),
	).toEqual([act("type", "a")]);
	expect(
		followUps(click.action, [act("press", "tab"), act("double_click")]),
	).toEqual([act("press", "tab")]);
});

test("a waiting step runs only right after its delivered predecessor on the unchanged task and window", () => {
	const field = "“Name” is empty now.";
	const waiting = (said = field, step = act("type", "Ada")): Sequence => ({
		ticket: "t",
		taskId: "task",
		revision: 3,
		frame: "",
		width: 240,
		height: 160,
		turn: 1,
		steps: [step],
		sent: {
			pid: 7,
			window: 9,
			bounds: "0,0,10,10",
			at: 1000,
			action: act("click", "Name", 5, 5).action,
			said,
		},
	});
	const now = {
		taskId: "task",
		revision: 3,
		time: 2000,
		pid: 7,
		window: 9,
		bounds: "0,0,10,10",
		turn: 2,
		width: 240,
		height: 160,
	};
	expect(nextInSequence(waiting(), now)).toEqual(act("type", "Ada"));
	expect(
		nextInSequence({ ...waiting(), sent: undefined }, now),
	).toBeUndefined();
	for (const change of [
		{ taskId: "other" },
		// The person took over or stopped.
		{ revision: 4 },
		{ time: 9001 },
		{ pid: 8 },
		{ window: 10 },
		{ bounds: "5,0,10,10" },
		{ width: 250 },
		{ turn: 1 },
		{ turn: 3 },
	])
		expect(nextInSequence(waiting(), { ...now, ...change })).toBeUndefined();
	// A step without an effect drops the rest, except the words for a text field
	// that may have had the text cursor before its click.
	const unchanged = {
		...now,
		unchanged: true,
	};
	expect(nextInSequence(waiting(), unchanged)).toEqual(act("type", "Ada"));
	expect(nextInSequence(waiting(""), unchanged)).toBeUndefined();
	expect(
		nextInSequence(waiting(field, act("press", "tab")), unchanged),
	).toBeUndefined();
	// A click on something that is no text field does not make typing safe.
	expect(nextInSequence(waiting(""), now)).toBeUndefined();
	expect(nextInSequence(waiting("“Wi-Fi” is on now."), now)).toBeUndefined();
	const type = act("type", "Ada");
	const key = act("press", "tab");
	const after = (before: typeof type, said = "") => ({
		...waiting(said).sent!,
		action: before.action,
		fingerprint: "name",
	});
	const clicked = after(act("click", "Name", 5, 5), field);
	expect(acceptsControl(type, "name", clicked)).toBe(true);
	expect(acceptsControl(type, "recipient", clicked)).toBe(false);
	expect(acceptsControl(type, "name", undefined)).toBe(false);
	expect(acceptsControl(key, "dialog:permission", clicked)).toBe(false);
	// An overlay in the same window took the focus: a key would act on it.
	for (const sent of [clicked, after(type, "Text inserted.")]) {
		expect(acceptsControl(key, "name", sent)).toBe(true);
		expect(acceptsControl(key, "overlay", sent)).toBe(false);
	}
	// A button click or a key may move the focus.
	for (const sent of [after(act("click", "Next", 5, 5), ""), after(key)])
		expect(acceptsControl(key, "next field", sent)).toBe(true);
	expect(nextInSequence(waiting("", key), now)).toEqual(key);

	const save = act("press", "cmd+s");
	const afterType = waiting("Text inserted.", save);
	afterType.sent!.action = type.action;
	expect(nextInSequence(afterType, now)).toEqual(save);
	afterType.sent!.said = "The field was editable.";
	expect(nextInSequence(afterType, now)).toBeUndefined();
	// Return after a typed sum that already ended in = would repeat it.
	const enter = act("press", "return");
	const sum = waiting("", enter);
	sum.sent!.action = act("type", "+21").action;
	expect(nextInSequence(sum, now)).toEqual(enter);
	sum.sent!.action = act("type", "+21=").action;
	expect(nextInSequence(sum, now)).toBeUndefined();
});

test("follow-ups that arrive after their first action was reviewed and sent get a turn only for that delivery, in time and in the unchanged window", async () => {
	const type = act("type", "Ada");
	let deliver!: (steps: (typeof type)[]) => void;
	const sent = {
		pid: 7,
		window: 9,
		bounds: "0,0,10,10",
		at: sequenceNow(),
		action: act("click", "Name", 5, 5).action,
		said: "“Name” is empty now.",
	};
	// As bound to the reviewed ticket before the model listed any follow-up.
	const bound: Sequence = {
		ticket: "reviewed",
		taskId: "task",
		revision: 3,
		frame: "",
		width: 240,
		height: 160,
		turn: 1,
		steps: [],
		tail: new Promise((resolve) => {
			deliver = resolve;
		}),
	};
	const now = () => ({
		taskId: "task",
		revision: 3,
		time: sequenceNow(),
		pid: 7,
		window: 9,
		bounds: "0,0,10,10",
		turn: 2,
		width: 240,
		height: 160,
	});
	// Not delivered: there is nothing to wait for and nothing to run.
	expect((await arrived(bound)).steps).toEqual([]);
	const delivered = { ...bound, sent };
	const signal = new AbortController().signal;
	for (const [sequence, turn] of [
		[delivered, { ...now(), bounds: "5,0,10,10" }],
		[
			{ ...delivered, sent: { ...sent, said: "Clicked." } },
			{ ...now(), unchanged: true },
		],
	] as const)
		// The stream is still pending, so rejecting an impossible turn must
		// resolve before the tail is released below.
		expect(
			(await arrivedForTurn(sequence, turn, signal))?.step,
		).toBeUndefined();
	const waiting = arrivedForTurn(
		delivered,
		{ ...now(), unchanged: true },
		signal,
	);
	setTimeout(deliver, 30, [type]);
	const next = await waiting;
	expect(next?.step).toEqual(type);
	const late = next!.due!;
	expect(late).toMatchObject({ ticket: "reviewed", steps: [type] });
	expect(late.tail).toBeUndefined();
	expect(nextInSequence(late, now())).toEqual(type);
	// The same checks as for steps that were there from the start.
	for (const change of [
		{ taskId: "other" },
		{ revision: 4 },
		{ pid: 8 },
		{ window: 10 },
		{ bounds: "5,0,10,10" },
		{ turn: 1 },
	])
		expect(nextInSequence(late, { ...now(), ...change })).toBeUndefined();
	// Follow-ups that come too late to get their turn are not waited for.
	const never = arrived({
		...bound,
		tail: new Promise(() => {}),
		sent: { ...sent, at: sequenceNow() - 7990 },
	});
	expect((await never).steps).toEqual([]);
});

test("capture-relative delivery tolerates planner jitter and drops stale actions", async () => {
	const capturedAt = 1000;
	const timing = { offsetMs: 450, expiryMs: 500 };
	const step = { ...act("press", "tab"), timing };
	const scope = {
		taskId: "task",
		revision: 3,
		pid: 7,
		window: 9,
		width: 240,
		height: 160,
	};
	const waiting: Sequence = {
		...scope,
		ticket: "t",
		frame: "",
		capturedAt,
		turn: 0,
		steps: [step],
		sent: {
			...scope,
			at: 1250,
			action: act("click", "Name", 5, 5).action,
			said: "",
		},
	};
	for (const scenario of [
		{ arrival: 1300, timerJitter: 4, deliveredAt: 1454 },
		{ arrival: 1420, timerJitter: 9, deliveredAt: 1459 },
		{ arrival: 1478, deliveredAt: 1478 },
		{ arrival: 1500 },
		{ arrival: 1340, timerJitter: 50 },
		{ arrival: 1340, focusChanged: true },
		{ arrival: 1340, stopped: true },
	]) {
		let time = scenario.arrival;
		let front = scope.window;
		const stop = new AbortController();
		const sample = () => ({ ...scope, turn: 1, time, window: front });
		const eligible = nextInSequence(waiting, sample());
		const window =
			eligible?.timing && deliveryWindow(capturedAt, eligible.timing, time);
		const posted: number[] = [];
		if (
			window &&
			(await waitForDelivery(
				window,
				stop.signal,
				() => time,
				async (ms) => {
					time += ms + (scenario.timerJitter ?? 0);
					if (scenario.focusChanged) front++;
					if (scenario.stopped) stop.abort();
				},
			)) &&
			// Simulate the native delivery check against the current window.
			nextInSequence(waiting, sample())
		)
			posted.push(time);
		expect(posted).toEqual(scenario.deliveredAt ? [scenario.deliveredAt] : []);
	}
});

test("a waiting click is dropped when other content is drawn at its place", () => {
	const size = { width: 400, height: 200 };
	// Stripes around the middle, as the outline of a control.
	const picture = (shift: number, at = 200) => {
		const pixels = new Uint8Array(size.width * size.height * 4);
		for (let y = 0; y < size.height; y++)
			for (let x = 0; x < size.width; x++)
				pixels.fill(
					Math.abs(x - at) < 16 && (x + shift) % 8 < 4 ? 255 : 40,
					(y * size.width + x) * 4,
					(y * size.width + x) * 4 + 4,
				);
		return pixels;
	};
	const middle = { x: 500, y: 500 };
	const bitmap = (frame: string) => ({
		...size,
		pixels: picture(Number(frame)),
	});
	const drag = { ...act("drag", "", 100, 100).action, x2: 500, y2: 500 };
	expect(sameTargets(drag, "0", "0", bitmap)).toBe(true);
	// The source stays fixed but the destination changed.
	expect(sameTargets(drag, "0", "4", bitmap)).toBe(false);
	const planned = patch(picture(0), size, middle);
	expect(planned).toMatchObject({ width: 32, height: 16 });
	expect(sameTarget(planned, patch(picture(0), size, middle))).toBe(true);
	expect(sameTarget(planned, patch(picture(4), size, middle))).toBe(false);
	// The pointer resting on the target in one picture is not a change there.
	const pointer = { x: 475, y: 440, width: 50, height: 120 };
	const covered = (frame: string) => {
		const shown = bitmap("0");
		if (frame === "pointer")
			for (let y = 90; y < 110; y++)
				for (let x = 191; x < 209; x++)
					shown.pixels.fill(
						x % 4 < 2 ? 255 : 0,
						(y * size.width + x) * 4,
						(y * size.width + x) * 4 + 4,
					);
		return shown;
	};
	const click = act("click", "", 500, 500).action;
	expect(sameTargets(click, "pointer", "0", covered)).toBe(false);
	expect(sameTargets(click, "pointer", "0", covered, [pointer])).toBe(true);
	// What changed outside it still counts.
	expect(sameTargets(click, "0", "4", bitmap, [pointer])).toBe(false);
	// Changes elsewhere, such as text typed into another field, do not count.
	const far = picture(0);
	far.fill(255, 0, size.width * 4 * 20);
	expect(sameTarget(planned, patch(far, size, middle))).toBe(true);
	// A picture of another size, or none, is never the same.
	expect(
		patch(picture(0), { width: 300, height: 200 }, middle),
	).toBeUndefined();
	expect(sameTarget(planned, undefined)).toBe(false);
	// At the edge the cut stays inside the picture.
	expect(patch(picture(0), size, { x: 999, y: 0 })).toMatchObject({
		width: 32,
		height: 16,
	});
});

test("only a matching named native button can narrow a follow-up check", () => {
	const click = act("click", "Next", 500, 600).action;
	const scope = buttonScope(click, "Next", "AXButton", 1000, 800)!;
	expect(scope.x).toBeLessThan(460);
	expect(scope.y + scope.height).toBeGreaterThan(625);
	expect(scope.y).toBeGreaterThan(400);
	for (const [label, role] of [
		["Back", "AXButton"],
		["", "AXButton"],
		["Next", "AXLink"],
	])
		expect(buttonScope(click, label, role, 1000, 800)).toBeUndefined();
	expect(
		buttonScope({ ...click, x: 2 }, "Next", "AXButton", 1000, 800),
	).toBeUndefined();
	expect(
		buttonScope(act("type", "Next").action, "Next", "AXButton", 1000, 800),
	).toBeUndefined();
});

test("a window that will not come forward ends the task at the second try", () => {
	const switches = switchAttempts();
	expect(switches.failed("a")).toBe(false);
	expect(switches.failed("a")).toBe(true);
	// Another task, or a switch that worked in between, starts over.
	expect(switches.failed("b")).toBe(false);
	switches.worked();
	expect(switches.failed("b")).toBe(false);
});
