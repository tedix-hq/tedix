/**
 * A few actions from one look at the screen. The first is planned and checked
 * like any single step. Each later one waits here until the step before it was
 * delivered, and is given out only while the task, the window and the picture
 * at each endpoint are as the model saw them. Otherwise the rest is dropped
 * and the next step is planned from a new picture. Nothing here sends input or
 * decides whether the person has to review a step.
 */
import {
	FOLLOW_UPS,
	MAX_ACTION_LATENESS_MS,
	MAX_SEQUENCE_OFFSET_MS,
	type StepTiming,
} from "@tedix/api-contract/utils/mac-control";
import { setTimeout as sleep } from "node:timers/promises";
import {
	actionPlaces,
	heldKeys,
	savesAfterTyping,
	type parseAction,
} from "./mac-control";
import { otherContent, type Glance, type Place } from "./mac-picture";
import type { Area } from "./mac-show";

type Action = NonNullable<ReturnType<typeof parseAction>>;
export type SequenceStep = {
	action: Action;
	routineEdit: boolean;
	completes?: boolean;
	copied?: boolean;
	timing?: StepTiming;
};

/** The next step has to be asked for this soon after the one before it. */
const NEXT_WITHIN_MS = 8000;
const simple = (a: Action) =>
	["click", "type", "press"].includes(a.action) && !heldKeys(a);

export const canTime = (action: Action) =>
	simple(action) ||
	(action.action === "drag" &&
		!heldKeys(action) &&
		(action.x !== action.x2 || action.y !== action.y2));

/** Same timestamp basis as the renderer's picture capture. */
export const sequenceNow = () => performance.timeOrigin + performance.now();
export type DeliveryWindow = { due: number; expiry: number };

/** See the packaged native input LICENSE for the timing adaptations. */
export function deliveryWindow(
	capturedAt: number | undefined,
	{ offsetMs, expiryMs }: StepTiming,
	now: number,
): DeliveryWindow | undefined {
	if (
		capturedAt === undefined ||
		!Number.isFinite(capturedAt) ||
		capturedAt > now ||
		!Number.isInteger(offsetMs) ||
		!Number.isInteger(expiryMs) ||
		offsetMs < 0 ||
		offsetMs > MAX_SEQUENCE_OFFSET_MS ||
		expiryMs <= offsetMs ||
		expiryMs - offsetMs > MAX_ACTION_LATENESS_MS ||
		now >= capturedAt + expiryMs
	)
		return;
	return { due: capturedAt + offsetMs, expiry: capturedAt + expiryMs };
}

/** Wait only for the scheduled time; stop can interrupt the wait immediately. */
export async function waitForDelivery(
	window: DeliveryWindow,
	signal: AbortSignal,
	now = sequenceNow,
	pause = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }),
) {
	while (!signal.aborted) {
		const time = now();
		if (time >= window.due) return time < window.expiry;
		await pause(Math.ceil(window.due - time), signal).catch(
			(error: unknown) => {
				if (!signal.aborted) throw error;
			},
		);
	}
	return false;
}

/** The follow-ups that may wait for their turn. Ends at the first that may not. */
export function followUps(first: Action, then: SequenceStep[]) {
	const kept: SequenceStep[] = [];
	if (first.action === "drag") {
		const next = then[0]?.action;
		if (next?.action !== "drag" || heldKeys(first) || heldKeys(next)) return [];
		// A zero-length drag could act like a click.
		if ([first, next].some((a) => a.x === a.x2 && a.y === a.y2)) return [];
		// Sharing either endpoint can make the second drag depend on the first.
		const prior = actionPlaces(first);
		if (
			actionPlaces(next).some((point) =>
				prior.some((p) => Math.hypot(p.x - point.x, p.y - point.y) <= 30),
			)
		)
			return [];
		return then.slice(0, 1);
	}
	if (!simple(first)) return kept;
	let previous = first;
	for (const step of then.slice(0, FOLLOW_UPS)) {
		const a = step.action;
		// Text twice in a row would go into one field. A place of its own is
		// for a click only.
		if (
			!simple(a) ||
			(a.action === "type" && previous.action === "type") ||
			(a.action !== "click" && (a.x || a.y))
		)
			break;
		kept.push(step);
		previous = a;
	}
	return kept;
}

export type Sequence = {
	/** Of the request for the step before these. */
	ticket: string;
	taskId: string;
	revision: number;
	/** The picture the model planned all of them on, and its size. */
	frame: string;
	capturedAt?: number;
	width: number;
	height: number;
	/** Where the mouse pointer is drawn in it. */
	pointer?: Area;
	/** The exact turn before these was planned. */
	turn: number;
	steps: SequenceStep[];
	/**
	 * The steps are still on their way from the model while the first action
	 * is reviewed and sent: `arrived` puts them in `steps`. Never rejects.
	 */
	tail?: Promise<SequenceStep[]>;
	/** The step before was delivered there. Missing: not yet. */
	sent?: {
		pid: number;
		window: number;
		bounds?: string;
		at: number;
		action: Action;
		fingerprint?: string;
		/** What its control says now, from the helper. */
		said: string;
	};
};

/**
 * The sequence with the steps that arrived after its first action was
 * planned. Waits for them only while they could still get their turn, and
 * only after exactly that action was delivered: otherwise there are none.
 */
export async function arrived(
	sequence: Sequence,
	signal?: AbortSignal,
): Promise<Sequence> {
	const { tail, sent } = sequence;
	if (!tail) return sequence;
	const timer = new AbortController();
	try {
		const steps = sent
			? await Promise.race([
					tail,
					sleep(Math.max(0, sent.at + NEXT_WITHIN_MS - sequenceNow()), [], {
						signal: signal
							? AbortSignal.any([signal, timer.signal])
							: timer.signal,
					}).catch(() => []),
				])
			: [];
		return { ...sequence, steps, tail: undefined };
	} finally {
		timer.abort();
	}
}

type SequenceTurn = {
	taskId: string;
	revision: number;
	time: number;
	pid: number;
	window: number;
	bounds?: string;
	turn: number;
	unchanged?: boolean;
	width: number;
	height: number;
};

/** Why the rest of a sequence cannot go on in this turn, for the log. */
function otherTurn(sequence: Sequence, now: SequenceTurn) {
	const { sent } = sequence;
	if (!sent) return "the step before was not delivered";
	if (sequence.taskId !== now.taskId || sequence.revision !== now.revision)
		return "the task changed";
	if (now.time < sent.at || now.time - sent.at > NEXT_WITHIN_MS)
		return "too late after the step before";
	if (!now.window || sent.pid !== now.pid || sent.window !== now.window)
		return "another window is in front";
	if (sent.bounds !== now.bounds) return "the window moved or changed size";
	if (sequence.width !== now.width || sequence.height !== now.height)
		return "the picture changed size";
	if (now.turn !== sequence.turn + 1) return "not the next turn";
}

const clickedTextField = (sent: NonNullable<Sequence["sent"]>) =>
	sent.action.action === "click" && /(?: is empty|”) now\.$/.test(sent.said);

/** Don't wait on the model stream if none of its steps could be used here. */
export async function arrivedForTurn(
	sequence: Sequence,
	now: SequenceTurn,
	signal: AbortSignal,
): Promise<
	| { due: Sequence; step: SequenceStep; unused?: undefined }
	| { unused: string; due?: undefined; step?: undefined }
	| undefined
> {
	const { sent } = sequence;
	const other = otherTurn(sequence, now);
	if (!sent || other) return { unused: other ?? "" };
	if (now.unchanged && !clickedTextField(sent))
		return { unused: "nothing changed in the picture" };
	const due = await arrived(sequence, signal);
	if (signal.aborted) return;
	const turn = { ...now, time: sequenceNow() };
	const step = nextInSequence(due, turn);
	return step ? { due, step } : { unused: unusedStep(due, turn) ?? "" };
}

/**
 * The step whose turn it is, or nothing when the rest has to be dropped. The
 * caller still checks its target on the screen and offers it like any other.
 */
export function nextInSequence(
	sequence: Sequence,
	now: SequenceTurn,
): SequenceStep | undefined {
	const step = sequence.steps[0];
	if (step && !unusedStep(sequence, now)) return step;
}

/** Why the next step of a sequence is dropped, or nothing when it may go on. */
function unusedStep(sequence: Sequence, now: SequenceTurn) {
	const { sent } = sequence;
	const step = sequence.steps[0];
	if (!step) return "the plan had no further step";
	const other = otherTurn(sequence, now);
	if (!sent || other) return other ?? "";
	if (
		step.timing &&
		!deliveryWindow(sequence.capturedAt, step.timing, now.time)
	)
		return "its time had passed";
	// A click into a field that already had the text cursor draws nothing new.
	// For the words that follow it, the helper's answer and `acceptsControl`
	// stand for the picture.
	const typingAfterClick =
		step.action.action === "type" && sent.action.action === "click";
	if (!typingAfterClick && now.unchanged)
		return "nothing changed in the picture";
	// Words go where a click put the cursor only if that was a text field.
	if (typingAfterClick && !clickedTextField(sent))
		return "the click did not land in a text field";
	if (
		savesAfterTyping(step.action, sent.action) &&
		(!step.routineEdit || !sent.said.startsWith("Text inserted."))
	)
		return "saving needs typing that was confirmed";
	// Text ending in = was already evaluated where keys are read one by one:
	// Return after it would repeat the sum.
	if (
		step.action.action === "press" &&
		/^(?:return|enter|=)$/.test(step.action.text) &&
		sent.action.action === "type" &&
		/[=\n]$/.test(sent.action.text)
	)
		return "the typed text already ended with that key";
}

/**
 * A form or an overlay can take the focus without changing the window. Words,
 * and a key after words or after a click into a field, go where the focus is:
 * replan unless that is still the control of the step before. A key has no place
 * in the picture, so nothing else would notice.
 */
export function acceptsControl(
	step: SequenceStep,
	identity: string | undefined,
	sent: Sequence["sent"],
) {
	if (!identity || identity === "unknown" || identity.startsWith("dialog:"))
		return false;
	// Typed text has no Tab or Return, so it leaves the focus in its field.
	const staysInField =
		step.action.action === "type" ||
		(step.action.action === "press" &&
			!!sent &&
			(sent.action.action === "type" || clickedTextField(sent)));
	return !staysInField || identity === sent?.fingerprint;
}

/**
 * What is around one point of a picture, as `mac-picture` cuts it out in the
 * page: 8 % of the width and half as high, in grey. `pixels` are four bytes
 * each, blue first, as Electron gives a bitmap.
 */
export function patch(
	pixels: Uint8Array,
	size: { width: number; height: number },
	{ x, y }: Place,
): Glance | undefined {
	if (
		size.width < 1 ||
		size.height < 1 ||
		pixels.length !== size.width * size.height * 4
	)
		return;
	const width = Math.min(
		size.width,
		Math.max(32, Math.round(size.width * 0.08)),
	);
	const height = Math.min(size.height, Math.round(width / 2));
	const edge = (middle: number, part: number, all: number) =>
		Math.max(0, Math.min(all - part, Math.round(middle - part / 2)));
	const left = edge((x / 1000) * size.width, width, size.width);
	const top = edge((y / 1000) * size.height, height, size.height);
	const light = new Uint8Array(width * height);
	for (let row = 0; row < height; row++)
		for (let column = 0; column < width; column++) {
			const i = ((top + row) * size.width + left + column) * 4;
			light[row * width + column] =
				(pixels[i + 2]! * 77 + pixels[i + 1]! * 150 + pixels[i]! * 29) >> 8;
		}
	return { width, height, light };
}

/** The same thing is drawn at this place in both pictures. */
export function sameTarget(
	planned: Glance | undefined,
	now: Glance | undefined,
) {
	return !!planned && !!now && !otherContent(planned, now);
}

/**
 * Where the pointer is drawn in a picture of `rect`, in its thousandths: room
 * for an arrow, a hand or a text cursor around the point it is at.
 */
export function pointerArea(
	at: Place,
	rect: { x: number; y: number; width: number; height: number },
): Area {
	return {
		x: ((at.x - 16 - rect.x) * 1000) / rect.width,
		y: ((at.y - 16 - rect.y) * 1000) / rect.height,
		width: (40 * 1000) / rect.width,
		height: (44 * 1000) / rect.height,
	};
}

/**
 * A queued independent button has already matched the original picture and
 * the native control. Check its neighbourhood again during review, without
 * invalidating it when the preceding action updates a separate readout.
 * All coordinates here are thousandths of the shared picture.
 */
export function buttonScope(
	action: Action,
	label: string | undefined,
	role: string | undefined,
	width: number,
	height: number,
): Area | undefined {
	if (
		action.action !== "click" ||
		heldKeys(action) ||
		role !== "AXButton" ||
		!label?.trim() ||
		label.trim() !== action.text.trim() ||
		!(width > 0 && height > 0)
	)
		return;
	const w = Math.max(80, 32000 / width) + 6000 / width;
	const h = (w * width) / (2 * height) + 6000 / height;
	if (
		action.x < w / 2 ||
		action.y < h / 2 ||
		action.x + w / 2 > 1000 ||
		action.y + h / 2 > 1000
	)
		return;
	return { x: action.x - w / 2, y: action.y - h / 2, width: w, height: h };
}

/** Decode each picture once, even when both ends of a drag need checking. */
export function sameTargets(
	action: Action,
	planned: string,
	current: string,
	decode: (frame: string) => {
		pixels: Uint8Array;
		width: number;
		height: number;
	},
	/** Where either picture has the pointer. It is not part of what is there. */
	pointers: (Area | undefined)[] = [],
) {
	const places = actionPlaces(action);
	if (!places.length) return true;
	try {
		const a = decode(planned);
		const b = decode(current);
		if (a.width !== b.width || a.height !== b.height) return false;
		const now = new Uint8Array(b.pixels);
		const inside = (v: number, size: number) =>
			Math.max(0, Math.min(size, Math.round((v / 1000) * size)));
		for (const area of pointers) {
			if (!area) continue;
			const left = inside(area.x, a.width) * 4;
			const right = inside(area.x + area.width, a.width) * 4;
			const bottom = inside(area.y + area.height, a.height);
			for (let y = inside(area.y, a.height); y < bottom; y++) {
				const row = y * a.width * 4;
				now.set(a.pixels.subarray(row + left, row + right), row + left);
			}
		}
		return places.every((place) =>
			sameTarget(patch(a.pixels, a, place), patch(now, b, place)),
		);
	} catch {
		return false;
	}
}

/**
 * A window that will not come to the front is tried twice in one task, then
 * the task stops and says so instead of planning the same switch again.
 */
export function switchAttempts(limit = 2) {
	let task = "";
	let failed = 0;
	return {
		/** Whether this failure was the last one allowed. */
		failed(taskId: string) {
			if (task !== taskId) failed = 0;
			task = taskId;
			return ++failed >= limit;
		},
		worked() {
			failed = 0;
		},
	};
}
