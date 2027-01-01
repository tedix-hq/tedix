import { reportEndedCallUsage } from "@tedix/workers-ai/ended-call-usage";
import { expect, it, vi } from "vite-plus/test";
import {
	closedRecords,
	macStepRecords,
} from "@tedix/api-contract/utils/mac-step-stream";
import {
	MAX_DRAWING_COMMANDS,
	stepSchema,
} from "@tedix/api-contract/utils/mac-control";

const click = {
	routineEdit: true,
	action: "click",
	x: 40,
	y: 20,
	x2: 0,
	y2: 0,
	// Text may look like the end of a record.
	text: 'Save "} ] \\',
};
const key = { action: "press", routineEdit: true, text: "tab" };
const delta = (text: string) =>
	`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: text })}\n\n`;
const completed = `event: response.completed\ndata: ${JSON.stringify({
	type: "response.completed",
	response: { usage: { input_tokens: 900, output_tokens: 40 } },
})}\n\n`;

/** A model reply whose parts the test sends one at a time. */
function model() {
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const cancelled = vi.fn();
	const report = vi.fn(async () => {});
	const response = reportEndedCallUsage(
		new Response(
			new ReadableStream<Uint8Array>({
				start: (c) => {
					controller = c;
				},
				cancel: cancelled,
			}),
			{ headers: { "content-type": "text/event-stream" } },
		),
		{ organizationId: "org_lark", executionId: "execution-1" },
		report,
	);
	return {
		response,
		cancelled,
		report,
		send: (part: string | Uint8Array) =>
			controller.enqueue(
				typeof part === "string" ? new TextEncoder().encode(part) : part,
			),
		end: () => controller.close(),
	};
}
const incomplete = () => Error("incomplete");
async function all(
	text: string,
	framed = true,
	finish = completed,
	timed = false,
	drawings = false,
) {
	const { response, send, end, report } = model();
	const records = macStepRecords(
		response,
		framed,
		incomplete,
		timed,
		undefined,
		false,
		{
			drawings,
			width: 80,
			height: 60,
		},
	);
	// Parts that split inside a record, a string and an event.
	const wire = delta(text.slice(0, 9)) + delta(text.slice(9)) + finish;
	send(wire.slice(0, 70));
	send(wire.slice(70));
	end();
	const seen: unknown[] = [];
	let error: unknown;
	try {
		for await (const record of records) seen.push(record);
	} catch (cause) {
		error = cause;
	}
	return { seen, error, report };
}

it.each([true, false])(
	"streams only closed drawings after the first action (follow-ups: %s)",
	async (framed) => {
		const { response, send } = model();
		const records = macStepRecords(
			response,
			framed,
			incomplete,
			false,
			undefined,
			false,
			{
				drawings: true,
				width: 80,
				height: 60,
			},
		);
		const label = {
			kind: "label",
			id: "target",
			x: 79,
			y: 59,
			text: 'Here "} ] \\',
		};
		const polyline = {
			kind: "polyline",
			id: "target",
			points: [
				{ x: 1, y: 2 },
				{ x: 3, y: 4 },
			],
		};
		const remove = { kind: "remove", id: "target" };
		const clear = { kind: "clear" };
		const plan = JSON.stringify({
			step: click,
			drawings: [label, polyline, remove, clear],
			...(framed ? { then: [key] } : {}),
		});
		const labelEnd = plan.indexOf('},{"kind":"polyline"') + 1;
		const pointsEnd = plan.indexOf(']},{"kind":"remove"') + 2;
		send(delta(plan.slice(0, labelEnd - 1)));
		expect((await records.next()).value).toEqual({ type: "step", step: click });
		send(delta(plan.slice(labelEnd - 1, labelEnd)));
		expect((await records.next()).value).toEqual({
			type: "drawing",
			drawing: label,
		});
		send(delta(plan.slice(labelEnd, pointsEnd)));
		expect((await records.next()).value).toEqual({
			type: "drawing",
			drawing: polyline,
		});
		send(delta(plan.slice(pointsEnd)) + completed);
		expect((await records.next()).value).toEqual({
			type: "drawing",
			drawing: remove,
		});
		expect((await records.next()).value).toEqual({
			type: "drawing",
			drawing: clear,
		});
		if (framed)
			expect((await records.next()).value).toEqual({ type: "then", step: key });
		expect((await records.next()).done).toBe(true);
	},
);

it("rejects unsupported, out-of-bounds, or action-bearing drawings without losing the action", async () => {
	const first = { type: "step", step: click };
	const label = { kind: "label", id: "target", x: 40, y: 30, text: "Here" };
	const plan = (drawings: object[]) =>
		JSON.stringify({ step: click, drawings, then: [key] });
	const disabled = await all(plan([label]));
	expect(disabled.seen).toEqual([first]);
	expect(disabled.error).toEqual(incomplete());

	for (const invalid of [
		{ ...label, kind: "unknown" },
		{ ...label, y: 60 },
		{ ...label, action: "click" },
		{ ...label, routineEdit: true },
		{ ...label, timing: null },
	]) {
		const result = await all(
			plan([invalid, label]),
			true,
			completed,
			false,
			true,
		);
		expect(result.seen).toEqual([first]);
		expect(result.error).toEqual(incomplete());
	}

	const excess = await all(
		plan(Array.from({ length: MAX_DRAWING_COMMANDS + 1 }, () => label)),
		true,
		completed,
		false,
		true,
	);
	expect(excess.seen).toEqual([
		first,
		...Array.from({ length: MAX_DRAWING_COMMANDS }, () => ({
			type: "drawing",
			drawing: label,
		})),
	]);
	expect(excess.error).toEqual(incomplete());
});

it("reads every field the model is told to return", async () => {
	const values = { boolean: false, integer: 1, string: "click" };
	const step = Object.fromEntries(
		stepSchema.required.map((name) => {
			const { type } =
				stepSchema.properties[name as keyof typeof stepSchema.properties];
			return [name, values[type as keyof typeof values]];
		}),
	);
	const { seen, error } = await all(JSON.stringify({ step, then: [step] }));
	expect(error).toBeUndefined();
	expect(seen).toEqual([
		{ type: "step", step },
		{ type: "then", step },
	]);
});

it("gives out the first action while the follow-ups still arrive, and reports the usage at the end", async () => {
	const { response, send, report, cancelled } = model();
	const records = macStepRecords(response, true, incomplete);
	const plan = JSON.stringify({ step: click, then: [key, key] });
	const split = plan.indexOf(',"then"') + 12;
	send(delta(plan.slice(0, 20)) + delta(plan.slice(20, split)));
	// The first follow-up has started and is not closed yet.
	expect(await records.next()).toEqual({
		done: false,
		value: { type: "step", step: click },
	});
	const second = records.next();
	await new Promise((resolve) => setTimeout(resolve, 20));
	expect(report).not.toHaveBeenCalled();
	send(delta(plan.slice(split)) + completed);
	// The provider has finished but the connection stays open.
	expect(await second).toEqual({
		done: false,
		value: { type: "then", step: key },
	});
	expect(await records.next()).toEqual({
		done: false,
		value: { type: "then", step: key },
	});
	expect(await records.next()).toEqual({ done: true, value: undefined });
	expect(report).toHaveBeenCalledExactlyOnceWith(
		expect.objectContaining({
			executionId: "execution-1",
			inputTokens: 900,
			outputTokens: 40,
		}),
	);
	expect(cancelled).toHaveBeenCalledOnce();
});

it("reads a wait named recall as recall, only when recall was offered", async () => {
	const region = { ...click, action: "wait", x: 10, y: 20, x2: 90, y2: 60 };
	const asked = { ...region, y: 0, y2: 0, text: "recall" };
	const first = async (step: object, offered: boolean) => {
		const { response, send, end } = model();
		const records = macStepRecords(
			response,
			false,
			incomplete,
			false,
			undefined,
			offered,
		);
		send(delta(JSON.stringify(step)) + completed);
		end();
		return (await records.next()).value?.step.action;
	};
	expect(await first(asked, true)).toBe("recall");
	expect(await first(asked, false)).toBe("wait");
	expect(await first({ ...region, text: "recall" }, true)).toBe("wait");
});

it("only sends timed input to clients that can enforce its window", async () => {
	const step = { ...click, timing: { offsetMs: 1500, expiryMs: 1550 } };
	const plan = JSON.stringify({ step, then: [] });
	expect((await all(plan)).seen).toEqual([]);
	expect((await all(plan, true, completed, true)).seen).toEqual([
		{ type: "step", step },
	]);
	const invalid = JSON.stringify({
		step: click,
		then: [{ ...key, timing: { offsetMs: 1500, expiryMs: 1551 } }, key],
	});
	const result = await all(invalid, true, completed, true);
	expect(result.seen).toEqual([{ type: "step", step: click }]);
	expect(result.error).toBeTruthy();
});

it("gives out no part of a record that is malformed or not closed, and nothing after it", async () => {
	const step = { type: "step", step: click };
	const then = { type: "then", step: key };
	const plan = (first: object, ...later: object[]) =>
		JSON.stringify({ step: first, then: later });
	for (const [text, seen, failed] of [
		[plan(click), [step], false],
		// The Mac takes seven follow-ups at most.
		[
			plan(click, ...Array.from({ length: 9 }, () => key)),
			[step, ...Array.from({ length: 7 }, () => then)],
			false,
		],
		// An action the Mac does not have, and a field too many.
		[plan({ ...click, action: "run" }), [], true],
		[plan({ ...click, command: "rm" }), [], true],
		// Only a click, words, a key or a drag may follow without a new look.
		[plan(click, key, { ...key, action: "scroll" }, key), [step, then], true],
		// Cut off inside the first action, and inside a follow-up.
		[plan(click).slice(0, 60), [], true],
		[plan(click, key).slice(0, -8), [step], true],
		// Another shape than a plan.
		[JSON.stringify({ then: [key], step: click }), [], true],
		[plan(click) + "{}", [step], true],
		[JSON.stringify(click), [], true],
	] as const) {
		const result = await all(text);
		expect([text, result.seen]).toEqual([text, seen]);
		expect([text, Boolean(result.error)]).toEqual([text, failed]);
		// The model was paid for either way.
		expect(result.report).toHaveBeenCalledOnce();
	}
	// A reply that ended without the model saying so counts for nothing more.
	const cut = await all(plan(click, key), true, "");
	expect(cut.seen).toEqual([step, then]);
	expect(cut.error).toBeTruthy();
	// Without follow-ups asked for, the plan is the one action.
	expect((await all(JSON.stringify(click), false)).seen).toEqual([step]);
	expect((await all(plan(click), false)).error).toBeTruthy();
	// Endless blanks end it while the model is still writing.
	const blank = model();
	const stuck = macStepRecords(blank.response, true, incomplete);
	blank.send(delta(plan(click).slice(0, -11) + "\n ".repeat(200)));
	expect((await stuck.next()).value).toEqual(step);
	await expect(stuck.next()).rejects.toThrow("incomplete");
	expect(blank.cancelled).toHaveBeenCalledOnce();
	const records = closedRecords(true);
	expect(records.push('{"step":{"a":"\\"}"}').length).toBe(1);
	expect(records.complete()).toBe(false);
	records.push(' , "then" : [ ] } ');
	expect(records.complete()).toBe(true);
});

it("reads each part of a segmented reply once, and drops follow-ups of a reply that does not add up", async () => {
	const typed = { ...click, action: "type", text: "Grüße" };
	const plan = JSON.stringify({ step: typed, then: [key] });
	const event = (type: string, fields: object) =>
		`data: ${JSON.stringify({ type, ...fields })}\n\n`;
	const part = (sequence_number: number, from: number, to?: number) =>
		event("response.output_text.delta", {
			sequence_number,
			delta: plan.slice(from, to),
		});
	const cut = plan.indexOf("Gr") + 2;
	const read = async (wire: string) => {
		const { response, send, end } = model();
		const records = macStepRecords(response, true, incomplete);
		// One byte at a time: lines and letters arrive in pieces.
		for (const byte of new TextEncoder().encode(wire))
			send(Uint8Array.of(byte));
		end();
		const seen: unknown[] = [];
		let failed = false;
		try {
			for await (const record of records) seen.push(record.step);
		} catch {
			failed = true;
		}
		return { seen, failed };
	};
	// The first part arrives again, also after the part that followed it.
	const repeated = part(3, 0, cut) + part(3, 0, cut) + part(4, cut);
	expect(
		await read(
			repeated +
				part(3, 0, cut) +
				event("response.output_text.done", { text: plan }) +
				completed,
		),
	).toEqual({ seen: [typed, key], failed: false });
	// The whole text is not what the parts added up to.
	expect(
		(
			await read(
				repeated +
					event("response.output_text.done", { text: plan + " " }) +
					completed,
			)
		).failed,
	).toBe(true);
	// Nothing after an error counts.
	expect(
		await read(part(1, 0, cut) + event("error", {}) + part(2, cut) + completed),
	).toEqual({ seen: [], failed: true });
});

it("ends the model call when the records are no longer read, and leaves its hold for the provider's log", async () => {
	const { response, send, report, cancelled } = model();
	const records = macStepRecords(response, true, incomplete);
	send(delta(JSON.stringify({ step: click, then: [key] }).slice(0, -6)));
	expect((await records.next()).value).toEqual({ type: "step", step: click });
	await records.return();
	expect(cancelled).toHaveBeenCalledOnce();
	expect(report).not.toHaveBeenCalled();
});
