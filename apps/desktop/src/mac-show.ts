/**
 * "Show me how to export this" points at each step and waits until the person
 * did it. Nothing is clicked. The phrases follow LocalDive's agent/phrases.py
 * (Apache-2.0, revision 06b0ed2); the waiting is our own.
 */
import { changedPoints, type Glance } from "./mac-picture";
import { spokenWords } from "./mac-turns";

const POLITE =
	"(?:(?:hey |ok |okay )?tedix )?(?:please |bitte )?(?:(?:can|could|would) you (?:please )?|(?:kannst|könntest) du )?";
const SHOW = new RegExp(
	`^${POLITE}(?:${[
		"show me (?:how|where|which|the way|the steps)",
		"(?:walk|guide|talk) me through",
		"teach me",
		"where(?: is| are| s| do| can| should| would| did| to)",
		"how (?:do|can|should|would) (?:i|we)",
		"how to",
		"(?:zeig|zeige)(?: mir| uns)?(?: bitte| mal)* (?:wie|wo|wohin|welche[nrsm]?|den weg|die schritte)",
		"mir (?:bitte )?(?:zeigen|erklären) (?:wie|wo)",
		"(?:wo|wohin)(?: ist| sind| finde| \\p{L}+ (?:ich|wir|man))",
		"wie \\p{L}+ (?:ich|wir|man)",
	].join("|")}) `,
	"u",
);

/** The person wants to be shown the way, not to have it done. */
export const asksToBeShown = (text: string) =>
	SHOW.test(`${spokenWords(text)} `);

const NEXT =
	/^(?:ok |okay )?(?:next|next step|done|i did it|did it|got it|ok|okay|and now|what now|what next|continue|go on|weiter|nächster schritt|fertig|erledigt|gemacht|hab ich|und jetzt|was jetzt)$/;

/** While being shown the way: the person did this step. */
export const wantsNextStep = (text: string) => NEXT.test(spokenWords(text));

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
	while (!input.signal.aborted) {
		const at = now();
		if (at - began >= atMost) return;
		const picture = input.glance();
		const seen = picture && without(picture, input.ignore);
		if (seen) {
			before ??= seen;
			if (!last || changedPoints(last, seen) >= NEWS_POINTS) calmSince = at;
			last = seen;
			const acted = input.acted() ?? 0;
			const news = acted > began || changedPoints(before, seen) >= NEWS_POINTS;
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
