import {
	ScreenActionRecordSchema,
	type ScreenRecordSchema,
} from "../schemas/mac-control";
import {
	FOLLOW_UPS,
	MAX_DRAWING_COMMANDS,
	recallAction,
	screenDrawingSchema,
	type ScreenContext,
} from "./mac-control";
import type { z } from "zod";

type ScreenRecord = z.infer<typeof ScreenRecordSchema>;
type ActionRecord = z.infer<typeof ScreenActionRecordSchema>;
type DrawingContext = Pick<ScreenContext, "drawings" | "width" | "height">;

/** More blanks in a row between records than any layout of a plan has. */
const ENDLESS_BLANKS = 200;

/**
 * Finds each closed record in a plan while its text still arrives. `framed`
 * text wraps the first action in `step` and has a `then` array. With drawings
 * enabled the plan is also wrapped and has a `drawings` array before `then`
 * (or no `then` for one-step and teaching plans).
 */
export function closedRecords(framed: boolean, drawings = false) {
	// What has to come next outside a record, without spaces.
	let expected = framed || drawings ? '{"step":' : "";
	let arrayType: "drawing" | "then" = drawings ? "drawing" : "then";
	let stage: "step" | "first" | "more" | "item" | "end" | "bad" = "step";
	let record = "";
	let depth = 0;
	let quoted = false;
	let escaped = false;
	let blanks = 0;
	return {
		/**
		 * After an action the model can go on with blanks until its output limit,
		 * which takes up to half a minute. No record follows them.
		 */
		endless: () => blanks > ENDLESS_BLANKS,
		/** The text ended where a whole plan ends. */
		complete: () => stage === "end" && !expected,
		push(text: string) {
			const found: { type: ScreenRecord["type"]; json: string }[] = [];
			for (const c of text) {
				if (stage === "bad") break;
				if (depth || !/\s/.test(c)) blanks = 0;
				else if (++blanks > ENDLESS_BLANKS) stage = "bad";
				if (depth) {
					record += c;
					if (quoted) {
						if (escaped) escaped = false;
						else if (c === "\\") escaped = true;
						else if (c === '"') quoted = false;
					} else if (c === '"') quoted = true;
					else if (c === "{" || c === "[") depth++;
					else if ((c === "}" || c === "]") && --depth === 0) {
						found.push({
							type: stage === "step" ? "step" : arrayType,
							json: record,
						});
						if (stage !== "step") stage = "more";
						else if (framed || drawings) {
							expected = drawings ? ',"drawings":[' : ',"then":[';
							stage = "first";
						} else stage = "end";
					}
				} else if (/\s/.test(c)) continue;
				else if (expected) {
					if (expected[0] === c) expected = expected.slice(1);
					else stage = "bad";
				} else if (c === "{" && stage !== "more" && stage !== "end") {
					record = c;
					depth = 1;
				} else if (c === "," && stage === "more") stage = "item";
				else if (c === "]" && (stage === "first" || stage === "more")) {
					if (arrayType === "drawing" && framed) {
						arrayType = "then";
						expected = ',"then":[';
						stage = "first";
					} else {
						expected = "}";
						stage = "end";
					}
				} else stage = "bad";
			}
			return found;
		},
	};
}

/**
 * The records of a plan that the model streams, each given out once it is
 * closed and valid for this request. Ends normally only after the model
 * finished a whole plan; anything else throws `incomplete` after the records
 * that were already whole. A part of the text that arrives again is read once,
 * and a whole text that differs from its parts throws too. `incomplete` is told when reading stopped early on
 * endless blanks: the usage of that call never arrives.
 *
 * Reading starts here, inside the request, so that the usage report at the end
 * of the model's reply still finds the request's store open. Stopping the
 * returned records stops the model call.
 */
export function macStepRecords(
	response: Response,
	framed: boolean,
	incomplete: (endless?: boolean) => Error,
	timed?: boolean,
	trackRead?: (read: Promise<void>) => void,
	recall?: boolean,
): AsyncGenerator<ActionRecord, void, void>;
export function macStepRecords(
	response: Response,
	framed: boolean,
	incomplete: (endless?: boolean) => Error,
	timed: boolean,
	trackRead: ((read: Promise<void>) => void) | undefined,
	recall: boolean,
	context: DrawingContext,
): AsyncGenerator<ScreenRecord, void, void>;
export function macStepRecords(
	response: Response,
	framed: boolean,
	incomplete: (endless?: boolean) => Error,
	timed = false,
	trackRead?: (read: Promise<void>) => void,
	/** The request offered earlier evidence, so the first action may recall it. */
	recall = false,
	context?: DrawingContext,
): AsyncGenerator<ScreenRecord, void, void> {
	const queue: ScreenRecord[] = [];
	let ended: { error?: unknown } | undefined;
	let wake: (() => void) | undefined;
	const reader = response.body?.getReader();
	const read = (async () => {
		if (!reader) throw incomplete();
		const drawings = context?.drawings
			? screenDrawingSchema(context)
			: undefined;
		const records = closedRecords(framed, !!drawings);
		const decoder = new TextDecoder();
		let buffer = "";
		let completed = false;
		let valid = true;
		let followUps = 0;
		let drawingCount = 0;
		let sequence = -1;
		let text = "";
		events: for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) {
				const data = /^data:\s*(.*)$/.exec(line.trim())?.[1];
				if (!data || data === "[DONE]") continue;
				let event: {
					type?: unknown;
					delta?: unknown;
					text?: unknown;
					sequence_number?: unknown;
				};
				try {
					event = JSON.parse(data);
				} catch {
					continue;
				}
				// The terminal event carries usage. The HTTP body can stay open.
				if (event?.type === "response.completed") {
					completed = true;
					break events;
				}
				if (
					event?.type === "response.incomplete" ||
					event?.type === "response.failed" ||
					event?.type === "error"
				)
					break events;
				// A part was lost or repeated: the follow-ups are not to be trusted.
				if (
					event?.type === "response.output_text.done" &&
					typeof event.text === "string" &&
					event.text !== text
				)
					valid = false;
				if (
					!valid ||
					event?.type !== "response.output_text.delta" ||
					typeof event.delta !== "string"
				)
					continue;
				// Read twice, a part could type its words twice.
				if (typeof event.sequence_number === "number") {
					if (event.sequence_number <= sequence) continue;
					sequence = event.sequence_number;
				}
				text += event.delta;
				for (const { type, json } of records.push(event.delta)) {
					let value: unknown;
					try {
						value = JSON.parse(json);
					} catch {}
					if (type === "drawing") {
						const checked = drawings?.safeParse(value);
						if (!checked?.success || ++drawingCount > MAX_DRAWING_COMMANDS) {
							valid = false;
							break;
						}
						queue.push({ type, drawing: checked.data });
						wake?.();
						continue;
					}
					const checked = ScreenActionRecordSchema.safeParse({
						type,
						step: recallAction(value, recall && type === "step"),
					});
					// Read on without it: the usage of the call is still to come.
					if (!checked.success || (checked.data.step.timing && !timed)) {
						valid = false;
						break;
					}
					// The Mac drops the rest anyway.
					if (type === "then" && ++followUps > FOLLOW_UPS) continue;
					queue.push(checked.data);
					wake?.();
				}
				if (records.endless()) throw incomplete(true);
			}
		}
		if (!completed || !valid || !records.complete()) throw incomplete();
	})().then(
		() => {
			ended = {};
		},
		(error: unknown) => {
			ended = { error };
		},
	);
	trackRead?.(read);
	void read.then(() => wake?.());
	return (async function* () {
		try {
			for (;;) {
				while (queue.length) yield queue.shift()!;
				if (ended) {
					if ("error" in ended) throw ended.error;
					return;
				}
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		} finally {
			// A reply that is still arriving is no longer wanted.
			void reader?.cancel().catch(() => {});
		}
	})();
}
