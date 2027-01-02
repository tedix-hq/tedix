/**
 * "Show me how to export this" points at each step and waits until the person
 * did it. Nothing is clicked. The planner declares that in its reply, in any
 * language, so that no request wording has to be recognized.
 */
import { changedPoints, type Glance } from "./mac-picture";

/**
 * Words heard while a step is shown: done with it, or a new request? Only the
 * picture is looked at, so no answer to this can send input.
 */
export const nextStepQuestion = (
	task: string,
	step: string | undefined,
	words: string,
) =>
	"Only look at this picture. Do not act. The person is being shown the way and does each step themselves. " +
	`Their request: ${JSON.stringify(task.slice(0, 1500))}. ` +
	(step
		? `The step shown to them: ${JSON.stringify(step.slice(0, 200))}. `
		: "") +
	`They then said: ${JSON.stringify(words.slice(0, 500))}. ` +
	"If they say that they did that step, or ask for the next one, in any language, action is done. " +
	"If they say anything else, such as a new request, a correction or a question, action is blocked.";

/** A part of the picture in thousandths. */
export interface Area {
	x: number;
	y: number;
	width: number;
	height: number;
}

/** The same picture with these parts blank, so changes there do not count. */
export function without(picture: Glance, areas: Area[]): Glance {
	const { width, height } = picture;
	const light = picture.light.slice();
	for (const area of areas) {
		const left = Math.max(0, Math.floor((area.x * width) / 1000));
		const right = Math.min(
			width,
			Math.ceil(((area.x + area.width) * width) / 1000),
		);
		const top = Math.max(0, Math.floor((area.y * height) / 1000));
		const bottom = Math.min(
			height,
			Math.ceil(((area.y + area.height) * height) / 1000),
		);
		for (let y = top; y < bottom; y++)
			if (left < right) light.fill(0, y * width + left, y * width + right);
	}
	return { width, height, light };
}

const EVERY_MS = 250;
/** The page has loaded, or the person stopped typing. */
const CALM_MS = 750;
/** A page that keeps moving is looked at anyway after this. */
const SETTLES_WITHIN_MS = 4_000;
const NEWS_POINTS = 2;

/** Ends once the person did something and the screen is calm again. */
export async function waitForStep(input: {
	/** The picture in which the step was found. */
	before: Glance | undefined;
	glance: () => Glance | undefined;
	/** When the person last clicked or typed, if this Mac reports it. */
	acted: () => number | undefined;
	/** Discard the old baseline and input after Control Mac obscures the screen. */
	resetAt?: () => number;
	/** The person asked to go on, or the callout's target was lost. */
	advance?: () => boolean;
	/** The shared window changed on screen, even if its picture did not. */
	windowChanged?: () => Promise<boolean>;
	/** The arrow and Control Mac itself. */
	ignore: Area[];
	/** Wait at least this long, so a video does not cause question after question. */
	atLeast: number;
	/** And at most this long. */
	atMost?: number;
	/** Calm for this long is enough. */
	calmFor?: number;
	settlesWithin?: number;
	signal: AbortSignal;
	/** Replaced by tests. */
	now?: () => number;
	wait?: (ms: number) => Promise<void>;
}): Promise<void> {
	const now = input.now ?? (() => performance.now());
	const wait =
		input.wait ?? ((ms: number) => new Promise((go) => setTimeout(go, ms)));
	const { atMost = Infinity, calmFor = CALM_MS } = input;
	const { settlesWithin = SETTLES_WITHIN_MS } = input;
	const began = now();
	let before = input.before && without(input.before, input.ignore);
	let last: Glance | undefined;
	let calmSince = began;
	let newsAt: number | undefined;
	let since = began;
	while (!input.signal.aborted) {
		if (input.windowChanged) {
			if ((await input.windowChanged()) || input.signal.aborted) return;
		}
		const at = now();
		if (at - began >= atMost) return;
		const picture = input.glance();
		const seen = picture && without(picture, input.ignore);
		if (seen) {
			if (input.advance?.()) return;
			const resetAt = input.resetAt?.() ?? began;
			if (resetAt > since) {
				since = resetAt;
				before = last = undefined;
				newsAt = undefined;
			}
			before ??= seen;
			if (!last || changedPoints(last, seen) >= NEWS_POINTS) calmSince = at;
			last = seen;
			const acted = input.acted() ?? 0;
			const news = acted > since || changedPoints(before, seen) >= NEWS_POINTS;
			const calm = at - calmSince >= calmFor;
			if (news) newsAt ??= at;
			// Something that only blinked is as it was.
			else if (calm) newsAt = undefined;
			if (
				newsAt !== undefined &&
				at - began >= input.atLeast &&
				at - acted >= calmFor &&
				(calm || at - newsAt >= settlesWithin)
			)
				return;
		}
		await wait(EVERY_MS);
	}
}
