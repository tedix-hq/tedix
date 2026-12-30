import { ScreenContextSchema } from "@tedix/api-contract/schemas/mac-control";
import { screenRequest } from "@tedix/api-contract/utils/mac-control";
import { expect, test } from "bun:test";
import { parseAction, screenPlanner } from "./mac-control";
import {
	acceptsControl,
	arrived,
	followUps,
	nextInSequence,
	patch,
	sameTarget,
	sameTargets,
	type Sequence,
} from "./mac-sequence";

const act = (action: string, text = "", x = 0, y = 0) => ({
	action: parseAction({ action, text, x, y, x2: 0, y2: 0 })!,
	routineEdit: true,
});

test("only asked-for follow-ups are planned, and an invalid one ends the list", async () => {
	const inputs: Parameters<typeof screenRequest>[0][] = [];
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
				},
				then: Promise.resolve([
					{ routineEdit: true, action: "type", x: 9, y: 9, text: "Ada" },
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
	};
	const single = await plan(input, signal);
	expect("then" in single && (await single.then)).toEqual([]);
	const several = await plan(input, signal, false, false, undefined, true);
	expect("then" in several && (await several.then)).toEqual([
		{ action: act("type", "Ada").action, routineEdit: true },
		{ action: act("click", "Save", 250, 250).action, routineEdit: false },
	]);
	// Teaching points at one step for the person and never asks for more.
	await plan(input, signal, false, true, undefined, true);
	expect(inputs.map((one) => one.steps)).toEqual([undefined, true, undefined]);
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
	expect(framed.stream).toBe(true);
	expect(Object.keys(framed.text.format.schema.properties)).toEqual([
		"step",
		"then",
	]);
	expect(screenRequest(inputs[0]!, undefined, true).text.format.schema).toBe(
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
	expect(followUps(click.action, four)).toHaveLength(3);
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
		history: 1,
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
		history: ["Opened the form", "click at 1% across"],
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
		{ history: ["Opened the form"] },
		{ history: [...now.history, "Not done, the screen changed first"] },
		{
			history: [
				"Opened the form",
				"click at 1% across\nNothing changed in the picture.",
			],
		},
	])
		expect(nextInSequence(waiting(), { ...now, ...change })).toBeUndefined();
	// A click on something that is no text field does not make typing safe.
	expect(nextInSequence(waiting(""), now)).toBeUndefined();
	expect(nextInSequence(waiting("“Wi-Fi” is on now."), now)).toBeUndefined();
	const type = act("type", "Ada");
	expect(acceptsControl(type, "name", "name")).toBe(true);
	expect(acceptsControl(type, "recipient", "name")).toBe(false);
	expect(acceptsControl(type, "name", undefined)).toBe(false);
	const key = act("press", "tab");
	expect(acceptsControl(key, "dialog:permission", "name")).toBe(false);
	expect(nextInSequence(waiting("", key), now)).toEqual(key);
});

test("follow-ups that arrive after their first action was reviewed and sent get a turn only for that delivery, in time and in the unchanged window", async () => {
	const type = act("type", "Ada");
	let deliver!: (steps: (typeof type)[]) => void;
	const sent = {
		pid: 7,
		window: 9,
		bounds: "0,0,10,10",
		at: Date.now(),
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
		history: 1,
		steps: [],
		tail: new Promise((resolve) => {
			deliver = resolve;
		}),
	};
	const now = () => ({
		taskId: "task",
		revision: 3,
		time: Date.now(),
		pid: 7,
		window: 9,
		bounds: "0,0,10,10",
		history: ["Opened the form", "click at 1% across"],
		width: 240,
		height: 160,
	});
	// Not delivered: there is nothing to wait for and nothing to run.
	expect((await arrived(bound)).steps).toEqual([]);
	const waiting = arrived({ ...bound, sent });
	setTimeout(deliver, 30, [type]);
	const late = await waiting;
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
		{ history: ["Opened the form"] },
	])
		expect(nextInSequence(late, { ...now(), ...change })).toBeUndefined();
	// Follow-ups that come too late to get their turn are not waited for.
	const never = arrived({
		...bound,
		tail: new Promise(() => {}),
		sent: { ...sent, at: Date.now() - 7990 },
	});
	expect((await never).steps).toEqual([]);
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
