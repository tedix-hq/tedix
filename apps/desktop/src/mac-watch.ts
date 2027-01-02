/**
 * "Tell me when the export is done." Watches the shared picture until
 * something is there. The picture is compared on this Mac; the model only gets
 * it after a real change. That a changed picture starts the next look is the
 * idea of MiniSkydive's screen watch (Apache-2.0); the code is our own.
 */
import { withoutOpeners } from "./mac-commands";
import { changedPoints, type Glance } from "./mac-picture";
import type { Area } from "./mac-show";

export const SCREEN_WAIT_MS = 30_000;
const REGION_SAMPLE_MS = 250;
const REGION_QUIET_MS = 1_250;
const REGION_LOOK_AFTER_MS = 2_000;
/** Tile size in thousandths of the shared picture. */
const REGION_TILE = 40;

/** Locate repeated motion; a separate change should wake the planner now. */
function quietTiles(
	baseline: Glance,
	before: Glance,
	now: Glance,
	region: Area,
) {
	const quiet: Area[] = [];
	const right = Math.min(1000, region.x + region.width);
	const bottom = Math.min(1000, region.y + region.height);
	for (let y = Math.max(0, region.y); y < bottom; y += REGION_TILE) {
		for (let x = Math.max(0, region.x); x < right; x += REGION_TILE) {
			const tile = {
				x,
				y,
				width: Math.min(REGION_TILE, right - x),
				height: Math.min(REGION_TILE, bottom - y),
			};
			const earlier = changedPoints(baseline, before, tile) > 0;
			const latest = changedPoints(before, now, tile) > 0;
			// A newly changed tile or a separate, already settled edit.
			if (earlier !== latest && changedPoints(baseline, now, tile) > 0)
				return undefined;
			if (!latest) quiet.push(tile);
		}
	}
	return quiet;
}

/**
 * Bounded, interruptible wait inspired by MiG-NJU/MiniSkydive's
 * src/skydive_agent/agent/runtime.py. The scope and geometry checks follow the
 * approach of Valen-Team/open-skydive's desktop/frame-delta.mjs (both Apache-2.0).
 */
export async function waitForRegion<Frame>(
	baseline: Glance,
	region: Area,
	input: {
		sample: () => { frame: Frame; glance: Glance } | undefined;
		focused: () => Promise<boolean>;
		signal: AbortSignal;
		deadline: number;
	},
): Promise<
	| { type: "changed"; frame: Frame }
	| { type: "stopped" | "focus" | "time" | "screen" }
> {
	const timeout = new AbortController();
	const deadlineTimer = setTimeout(
		() => timeout.abort(),
		Math.max(0, input.deadline - Date.now()),
	);
	const signal = AbortSignal.any([input.signal, timeout.signal]);
	const interrupted = () => {
		if (input.signal.aborted) return { type: "stopped" } as const;
		if (timeout.signal.aborted || Date.now() >= input.deadline)
			return { type: "time" } as const;
	};
	const stopped = new Promise<void>((resolve) =>
		signal.addEventListener("abort", () => resolve(), { once: true }),
	);
	let before = baseline;
	let lastChange = 0;
	let firstChange: number | undefined;
	let firstSample = true;
	let quietAreas: Area[] | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		for (;;) {
			const ended = interrupted();
			if (ended) return ended;
			const focused = await Promise.race([input.focused(), stopped]);
			const cancelled = interrupted();
			if (cancelled) return cancelled;
			if (!focused) return { type: "focus" };
			const sample = input.sample();
			if (
				!sample ||
				sample.glance.width !== baseline.width ||
				sample.glance.height !== baseline.height
			)
				return { type: "screen" };
			const at = Date.now();
			if (changedPoints(before, sample.glance, region) > 0) {
				// If the region still matched when this wait began, a new
				// change might only be visible in this sample. Wake right away.
				if (!firstSample && firstChange === undefined)
					return { type: "changed", frame: sample.frame };
				if (quietAreas) {
					if (
						quietAreas.some((tile) =>
							changedPoints(before, sample.glance, tile),
						)
					)
						return { type: "changed", frame: sample.frame };
				} else if (firstChange !== undefined) {
					quietAreas = quietTiles(baseline, before, sample.glance, region);
					if (!quietAreas) return { type: "changed", frame: sample.frame };
				}
				firstChange ??= at;
				lastChange = at;
				before = sample.glance;
			}
			firstSample = false;
			// Motion stopping matters even if the picture returns to its baseline.
			// Periodic looks still let the planner see changes amid ongoing motion.
			if (
				firstChange !== undefined &&
				(at - lastChange >= REGION_QUIET_MS ||
					at - firstChange >= REGION_LOOK_AFTER_MS)
			)
				return { type: "changed", frame: sample.frame };
			await Promise.race([
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, REGION_SAMPLE_MS);
				}),
				stopped,
			]);
		}
	} finally {
		clearTimeout(deadlineTimer);
		clearTimeout(timer);
	}
}

export interface WatchRequest {
	/** What the person waits for, in their words: "the export is done". */
	until: string;
	/** Say it, end Control Mac, or carry out this next task. */
	then: "tell" | "stop" | { task: string };
}

// A completion clause can refer back to the running task without naming a
// screen target. Require a pronoun and a completion predicate; an explicit
// subject or object (e.g. "the download") is still a screen condition.
const REFERENCE = "(?:it|that|this)";
const EN_COMPLETION = "(?:done|finished|complete(?:d)?)";
const DE_REFERENCE = "(?:das|es|dies)";
const DE_COMPLETION = "(?:fertig|erledigt|abgeschlossen|beendet)";
const APOSTROPHE = "['’]?";
const REFERENCE_AUX = `(?: (?:is|has been)|${APOSTROPHE}s)`;
const TASK_COMPLETION =
	`(?:${REFERENCE}${REFERENCE_AUX} ${EN_COMPLETION}` +
	`|you(?: are|${APOSTROPHE}re) ${EN_COMPLETION}(?: with ${REFERENCE})?` +
	`|you(?: have|${APOSTROPHE}ve) (?:finished(?: ${REFERENCE})?|(?:completed|done) ${REFERENCE})` +
	`|you (?:finish(?: up)?|complete)(?: ${REFERENCE})?` +
	`|${DE_REFERENCE} ${DE_COMPLETION} (?:ist|wurde)` +
	`|du (?:(?:damit )?(?:fertig|durch) bist|${DE_REFERENCE} ${DE_COMPLETION} hast))`;
const taskCompletion = new RegExp(`^${TASK_COMPLETION}$`, "iu");

export const waitsForTaskCompletion = (request: WatchRequest) =>
	typeof request.then === "object" && taskCompletion.test(request.until);

const WHEN = "(?:(?<when>when)|once|as soon as)";
const WENN = "(?:(?<wenn>wenn)|sobald)";
// Keep "after that, ..." and "after that click ..." as ordinary continuations.
const AFTER = `after(?= (?:you(?:${APOSTROPHE}(?:re|ve))?|${REFERENCE}${REFERENCE_AUX}) )`;
const NACHDEM = "nachdem";
const TELL = [
	`(?:tell me|let me know|notify me|alert me|warn me|give me a shout|say something) ${WHEN}`,
	`(?:sag(?:e)? mir(?: bescheid)?|sag(?:e)? bescheid|gib mir bescheid|gib bescheid|melde dich|informiere mich|warne mich),? ${WENN}`,
];
const STOP = [
	`(?:stop|finish|end)(?: (?:sharing|watching|control mac|the session))? ${WHEN}`,
	`(?:stopp?|hör auf|höre auf|beende(?: das)?),? ${WENN}`,
];
const NEXT = ["wait until", WHEN, "warte,? bis", WENN, AFTER, NACHDEM];
/** "Tell me when the meeting is" asks for a time and waits for nothing. */
const ASKS_FOR_A_TIME = / (?:is|are|was|were|starts?|begins?|opens?|closes?)$/i;
const ENGLISH_AUX =
	"(?:(?:am|is|are|was|were|do|does|did|has|have|had|will|would|shall|should|can|could|may|might|must|ought)(?:n['’]t)?|(?:can|won|shan)['’]t)";
const GERMAN_AUX =
	"(?:bin|bist|ist|sind|seid|war|warst|waren|wart|habe|hast|hat|haben|habt|hatte|hattest|hatten|hattet|werde|wirst|wird|werden|werdet|wurde|wurdest|wurden|wurdet)";
const ENGLISH_INVERSION = new RegExp(
	`^(?:(?:exactly|on earth) )?${ENGLISH_AUX}(?: |$)`,
	"i",
);
const REQUEST_MODAL = "(?:can|could|will|would)";
const DE_MODAL = "(?:kann(?:st)?|könn(?:en|t|te|test)|würde(?:st|n|t)?)";
const GERMAN_INVERSION = new RegExp(
	`^(?:${GERMAN_AUX}|${DE_MODAL})(?: |$)`,
	"i",
);
const QUESTION_START = `(?:${ENGLISH_AUX}|${GERMAN_AUX}|${DE_MODAL}|who|what|when|where|why|which|how|wer|was|wann|wo|warum|wieso|wie)(?: |$)`;
const QUESTION_HEAD = new RegExp(`^${QUESTION_START}`, "i");
const EN_REQUEST = new RegExp(`^${REQUEST_MODAL} you(?= |$) ?(.*)$`, "i");
const DE_REQUEST = new RegExp(`^${DE_MODAL} (?:du|ihr)(?= |$) ?(.*)$`, "i");
const REQUEST_TAG = new RegExp(`, (?:${REQUEST_MODAL} you|okay|ok)$`, "i");
// A modal can ask about a state, knowledge, or ability to see. It can also
// introduce an embedded question. Neither authorizes a follow-up action.
const EN_READ =
	/^(?:be|have|know|see|remember|understand|tell me|let me know)(?: |$)/i;
const DE_READ = /(?:^| )(?:sein|haben|wissen|sehen|erkennen)$/i;
// A modal alone is not an instruction. Require a direct UI operation in the
// position of the main verb (English verb-first, German infinitive-last).
const EN_ACTION =
	/^(?:click|tap|press|scroll|choose|select|open|close|dismiss|type|enter|copy|paste|drag|move|save|switch|zoom)(?: |$)/i;
const DE_ACTION =
	/(?:^| )(?:klicken|tippen|drücken|scrollen|auswählen|öffnen|schließen|eingeben|kopieren|einfügen|ziehen|verschieben|speichern|wechseln|zoomen)$/i;
const DE_IMPERATIVE =
	/^(?:klick|tipp|drück|scroll|wähl|öffn|schließ|gib|kopier|füg|zieh|verschieb|speicher|wechsel|zoom)e?(?: |$)/i;
export const startsScreenAction = (words: string) =>
	EN_ACTION.test(words) || DE_IMPERATIVE.test(words);
const QUESTION_ALTERNATIVE = new RegExp(` (?:or|oder) ${QUESTION_START}`, "i");
/** Bare "do" and "have" can also start commands. */
const IMPERATIVE_OR_AUX = /^(?:do|have)(?: |$)/i;
const AUX_WITH_SUBJECT = /^(?:do|have) (?:i|you|he|she|we|they) /i;
const ONLY_TELL =
	/^(?:tell me|let me know|notify me|sag(?:e)? (?:mir )?bescheid|sag(?:e)? es mir|gib (?:mir )?bescheid|melde dich)$/i;
const ONLY_STOP = /^(?:stop|stopp?|hör auf|höre auf)$/i;

const whole = (patterns: string[]) =>
	patterns.map((pattern) => new RegExp(`^${pattern}$`, "di"));
const tells = whole(TELL.map((prefix) => `${prefix} (?<until>.+)`));
const stops = whole(STOP.map((prefix) => `${prefix} (?<until>.+)`));
/** `markBoundary` puts these where the condition ends. */
const nexts = whole(
	NEXT.map((prefix) => `${prefix} (?<until>.+?)\0+ (?<task>.+)`),
);
const unpunctuatedCompletion = whole(
	[WHEN, WENN, AFTER, NACHDEM].map(
		(prefix) => `${prefix} (?<until>${TASK_COMPLETION}) (?<task>.+)`,
	),
);
const nextPrefixes = NEXT.map((prefix) => new RegExp(`^${prefix} `, "i"));
const watchPrefixes = [...TELL, ...STOP, ...NEXT].map(
	(prefix) => new RegExp(`^${prefix}(?: |$)`, "i"),
);

const PLEASE = "(?:pretty please|please|bitte(?: schön| sehr)?)";
const THANKS =
	"(?:thank you(?: very much| so much)?|thanks(?: a lot| so much)?|danke(?: schön| sehr| dir)?|dankeschön|vielen dank|(?:(?:hey|ok|okay),? )?tedix)";
/** Quotes are not in here: quoted words are something to write or to find. */
const MARKS = String.raw`[\s,.!?;:…¿¡–—-]`;
/** A task of only these asks for nothing. */
const ONLY_POLITENESS = new RegExp(
	`^${MARKS}*(?:(?:${PLEASE}|${THANKS})(?:${MARKS}+(?:(?:and|und) )?|$))+$`,
	"i",
);
/** "please" needs no comma before it; thanks and the name do. */
const CLOSERS = new RegExp(
	`(?:(?:${MARKS}*[,.!?;:…–—-])? ${PLEASE}|${MARKS}*[,.!?;:…–—-] ${THANKS})*${MARKS}*$`,
	"i",
);

/**
 * Without "please", "thanks" or punctuation at the end, only to recognise a
 * phrase. What is waited for or done keeps every word: "type No, thank you".
 */
const unpolite = (words: string) => words.replace(CLOSERS, "");

const watchWords = (text: string) =>
	withoutOpeners(
		text
			.normalize("NFC")
			.replace(/\s+/g, " ")
			.trim()
			.replace(/[.!…]+$/u, ""),
	);

/** Partial speech must not plan a watch before its condition or task is heard. */
export const startsWatchRequest = (text: string) =>
	watchPrefixes.some((prefix) => prefix.test(watchWords(text)));

const QUOTE_END = new Map([
	['"', '"'],
	["“", "”"],
	["„", "“"],
	["«", "»"],
	["‹", "›"],
	["‘", "’"],
	["‚", "‘"],
	["'", "'"],
	["「", "」"],
	["『", "』"],
]);
// Ignore apostrophes inside words (including decomposed letters), not the
// delimiters around them. All offsets still refer to the original sentence.
const QUOTE_MARK =
	/["“”„«»‹›‘‚「」『』]|(?<![\p{L}\p{M}\p{N}])['’]|['’](?![\p{L}\p{M}\p{N}])/gu;
const WORD_END = /[\p{L}\p{M}\p{N}]$/u;

/** An incomplete or ambiguous quote must never let its comma split a watch. */
function maskQuotes(text: string) {
	let masked = "";
	let from = 0;
	let start = 0;
	let end: string | undefined;
	const closed = new Set<string>();
	for (const { 0: mark, index } of text.matchAll(QUOTE_MARK)) {
		if (end) {
			if (mark === end) {
				masked += text.slice(from, start) + "_".repeat(index + 1 - start);
				from = index + 1;
				closed.add(mark);
				end = undefined;
			}
		} else if (
			(mark === "'" || mark === "’") &&
			WORD_END.test(text[index - 1] ?? "")
		) {
			// A possessive outside a quote is fine unless it could be the
			// actual closing mark of a single-quoted label we just split.
			if (closed.has(mark)) return undefined;
		} else {
			end = QUOTE_END.get(mark);
			if (!end) return undefined;
			start = index;
		}
	}
	return end ? undefined : masked + text.slice(from);
}

function taskKind(tail: string) {
	const asked = withoutOpeners(unpolite(tail));
	const command = asked.replace(REQUEST_TAG, "");
	const english = EN_REQUEST.exec(command)?.[1];
	const german = DE_REQUEST.exec(command)?.[1];
	const verbPhrase = withoutOpeners(english ?? german ?? command);
	if (
		(english !== undefined || german !== undefined || command !== asked) &&
		QUESTION_ALTERNATIVE.test(verbPhrase)
	)
		return "question";
	if (ONLY_TELL.test(verbPhrase)) return "tell";
	if (ONLY_STOP.test(verbPhrase)) return "stop";
	if (english !== undefined || command !== asked) {
		if (EN_READ.test(verbPhrase)) return "question";
		if (EN_ACTION.test(verbPhrase)) return "task";
		if (english !== undefined) return "clarify";
	}
	if (german !== undefined) {
		if (DE_READ.test(verbPhrase)) return "question";
		return DE_ACTION.test(verbPhrase) &&
			!/(?:^| )nicht(?: |$)/i.test(verbPhrase)
			? "task"
			: "clarify";
	}
	if (
		(QUESTION_HEAD.test(command) &&
			(!IMPERATIVE_OR_AUX.test(command) || AUX_WITH_SUBJECT.test(command))) ||
		/\?$/.test(tail)
	)
		return "question";
	return "task";
}

// Where a condition ends. A comma also sets off a part of the condition ("the
// dialog, the blue one, appears"), so what follows it has to be able to start
// an instruction. These words never do: they go on with a clause or noun.
const CONTINUES = new RegExp(
	"^(?:" +
		"the|an?|an?other|these|those|my|your|his|her|its|our|their|it|he|she|we|they|" +
		"and|or|but|nor|not|only|even|maybe|perhaps|who(?:m|se)?|wh(?:ich|at|en|ere|y)(?:ever)?|while|whether|how(?:ever)?|" +
		"that|this|if|unless|because|since|although|though|until|till|as|than|once|" +
		"all|both|each|every|either|neither|one|ones|some|any|none|no|(?:some|any|every|no)(?:thing|one|body|where)|" +
		"in|inside|into|on|onto|at|with|within|without|by|for|from|of|off|to|towards?|near|next to|above|below|under|underneath|over|" +
		"behind|beside|besides|between|beyond|among|around|across|against|along|alongside|opposite|outside|after|before|during|despite|like|except|via|about|" +
		"der|die|das|den|dem|des|ein(?:e[rnms]?)?|kein(?:e[rnms]?)?|dies(?:e[rnms]?)?|es|er|sie|wir|und|oder|aber|sondern|nicht|nur|auch|sogar|vielleicht|" +
		"welche[rnms]?|wer|was|wo|wann|wenn|weil|obwohl|falls|ob|dass|sobald|nachdem|bis|alle|beide|jede[rnms]?|" +
		"im|am|ans|auf|mit|ohne|bei|beim|von|vom|zu|zum|zur|nach|vor|über|unter|neben|zwischen|hinter|aus|für|gegen|durch|seit|während|trotz" +
		")(?![\\p{L}\\p{N}])",
	"iu",
);
const OBJECT =
	"(?:the|an?|it|this|them|these|those|him|her|me|us|my|your|his|its|our|their|die|den|dem|das|ein(?:e[nmr]?)?|mir|mich|ihn|es|diese[nmrs]?|meine?[nmr]?|deine?[nmr]?)(?![\\p{L}\\p{N}])";
/** "is visible", "has loaded", "can be seen": a predicate without its subject. */
const PREDICATE_AUX = new RegExp(
	`^(?!do)(?:${ENGLISH_AUX}|${GERMAN_AUX})(?! (?:i|you|he|she|we|they|ich|du|ihr|sie|wir|es|${OBJECT})(?: |$))(?: |$)`,
	"iu",
);
/** "appears", "goes away". A command has no such ending ("press", "focus"). */
const ENGLISH_FINITE = /^\p{Ll}*[^\P{Ll}aisu]s(?![\p{L}\p{N}'’])/u;
/** In a German condition the finite verb comes last. */
const GERMAN_FINITE = new RegExp(`^\\p{L}{2,}t$|(?:^| )${GERMAN_AUX}$`, "iu");
/** An unlisted verb with its object: "mute it", "refresh the page". */
const VERB_OBJECT = new RegExp(
	`^(?!\\S+(?:ly|ing|ed) )[\\p{L}\\p{M}-]+ ${OBJECT}`,
	"iu",
);
const verbsOf = (pattern: RegExp) =>
	pattern.source.slice(1, pattern.source.lastIndexOf("(?: |$)"));
/** "appear click the pear": the comma before the action was not written. */
const runOn = (english: string) =>
	new RegExp(
		`(?<!(?:^|[ ,])(?:and|or|then|to|you|i|we|they|not|never|und|oder|dann|\\p{L}+n['’]t)) (?:${english} |(?:click|tap) on |${verbsOf(DE_IMPERATIVE)} (?:auf )?)${OBJECT}`,
		"iu",
	);
const RUN_ON = runOn(verbsOf(EN_ACTION));
/** In a condition people also open and close things: "when users open the file". */
const CONDITION_RUN_ON = runOn("(?:click|tap|press|scroll)");
const REQUEST_INSIDE = new RegExp(
	` (?:${REQUEST_MODAL} you|${DE_MODAL} (?:du|ihr)) `,
	"i",
);
/** "the dialog" alone says nothing about it yet. */
const BARE_NOUN = /^(?:(?:the|an?) \S+|(?:der|die|das|eine?) \p{Lu}\S*)$/u;
const SPLIT = /(?:,? (?:(?:and|und) )?(?:then|dann)|,)(?= )/gi;
const LEAD_IN =
	/^(?:(?:first|next|now|just|also|zuerst|jetzt|go(?: ahead)?(?: and)?|(?!apply |reply )\p{L}+ly) )+/iu;
/** What is typed can hold any words and commas. */
const DICTATES = /^(?:type|enter|tippe?|gib) /i;

type Head = "start" | "predicate" | "part" | "unknown";

/** What the words after a comma can be. `part` ends at the next one. */
function headOf(words: string, part: string, german: boolean): Head {
	if (EN_REQUEST.test(words) || DE_REQUEST.test(words)) return "start";
	const kind = taskKind(part);
	if (kind === "tell" || kind === "stop") return "start";
	if (PREDICATE_AUX.test(words)) return "predicate";
	if (german && DE_ACTION.test(part)) return "start";
	if (CONTINUES.test(words)) return "part";
	const joined = /^\S+ (?:and|or|und|oder) (.+)$/i.exec(part);
	const joins = joined && headOf(joined[1]!, joined[1]!, german) === "start";
	if (/^(?:wait|warte)(?: |$)/i.test(part) || startsScreenAction(part))
		// "open or closed" describes something; "copy or move it" does not.
		return joined && !joins ? "unknown" : "start";
	if (!german && ENGLISH_FINITE.test(words)) return "predicate";
	if (QUESTION_HEAD.test(words) || VERB_OBJECT.test(words) || joins)
		return "start";
	return german && GERMAN_FINITE.test(part) ? "predicate" : "unknown";
}

/**
 * Marks the delimiter between the whole condition and its task. Undefined if
 * that place is not certain: an early one would act on a part of the condition.
 */
function markBoundary(syntax: string) {
	const from = nextPrefixes
		.map((prefix) => prefix.exec(syntax)?.[0].length)
		.find((length) => length !== undefined);
	if (from === undefined) return;
	const german = /^(?:warte|wenn|sobald|nachdem)/i.test(syntax);
	const said = unpolite(syntax);
	const cuts = [...said.matchAll(SPLIT)]
		.map(({ 0: mark, index }) => ({ index, end: index + mark.length }))
		.filter(
			({ index, end }) =>
				index > from && !ONLY_POLITENESS.test(said.slice(end + 1)),
		)
		.map((cut, i, all) => {
			const tail = withoutOpeners(said.slice(cut.end + 1));
			const words = tail.replace(LEAD_IN, "");
			const next = all[i + 1];
			const part = next
				? unpolite(words.slice(0, next.index - said.length))
				: words;
			// Masked quoted words before a comma name something. They ask for nothing.
			const head =
				next && words.startsWith("_") ? "part" : headOf(words, part, german);
			return { ...cut, words, part, head, led: words !== tail };
		});
	const mark = ({ index, end }: { index: number; end: number }) =>
		syntax.slice(0, index) + "\0".repeat(end - index) + syntax.slice(end);
	let bare =
		cuts[0] && BARE_NOUN.test(syntax.slice(from, cuts[0].index).trim());
	for (const [i, cut] of cuts.entries()) {
		const { head, words, part } = cut;
		const later = cuts.slice(i + 1);
		if (bare) {
			bare = head === "part" || head === "start";
			continue;
		}
		if (head === "part" || head === "predicate") continue;
		const ahead = syntax.slice(cuts[i - 1]?.end ?? from - 1, cut.index);
		if (CONDITION_RUN_ON.test(ahead)) return;
		if (head === "start") {
			if (DICTATES.test(words)) return mark(cut);
			// "the blue button, select all, appears": not yet the task.
			if (later.some((c) => c.head === "predicate" || RUN_ON.test(c.part)))
				return;
			// "shows copy, paste, and delete": actions without an object can be names.
			if (
				/^\S+(?: to)?$/.test(part) &&
				later.some((c) => c.head === "part" || c.head === "unknown")
			)
				return;
			return mark(cut);
		}
		// An unlisted verb can only be told from "bread" if nothing else is open.
		return later.length ||
			cut.led ||
			cuts.slice(0, i).some((c) => c.head === "unknown") ||
			RUN_ON.test(part) ||
			/^\S+ (?:or|oder) /i.test(part) ||
			(/^\S+ (?:and|und) /i.test(part) && !startsScreenAction(part))
			? undefined
			: mark(cut);
	}
	// "When exactly is the dentist, any idea?" needs an answer, not a watch.
	return cuts[0] && /\?$/.test(syntax) && !REQUEST_INSIDE.test(syntax)
		? mark(cuts[0])
		: undefined;
}

/** An ambiguous label needs clarification; an inquiry needs a read-only answer. */
export function watchIntent(
	text: string,
): WatchRequest | "clarify" | "question" | undefined {
	const said = watchWords(text);
	if (!watchPrefixes.some((prefix) => prefix.test(said))) return;
	const syntax = maskQuotes(said);
	if (syntax === undefined) return "clarify";
	const find = (
		patterns: RegExp[],
		syntax: string,
		then?: "tell" | "stop",
		inferred = false,
	) => {
		for (const pattern of patterns) {
			const match = pattern.exec(syntax);
			if (!match) continue;
			const found = match.groups!;
			const clause = unpolite(found.until!);
			if (!clause) continue;
			const task = found.task;
			// A missing separator is safe to infer only after a task-completion
			// clause and before a verb in command position.
			if (inferred && !startsScreenAction(withoutOpeners(task!))) continue;
			// A second question is part of an inquiry, not a task to run later.
			const tail = task ?? found.until!.split(", ").slice(1).at(-1);
			// "the dialog, the blue one, is visible" goes on with the condition.
			const kind =
				tail &&
				(task || /\?$/.test(syntax) || !PREDICATE_AUX.test(tail)) &&
				taskKind(tail);
			if (kind === "question") return kind;
			if (kind === "clarify" || /\?/.test(clause)) return "clarify" as const;
			if (found.when && then === "tell" && ASKS_FOR_A_TIME.test(clause))
				return "question" as const;
			// Inversion could be a question or part of an unquoted screen label.
			// A predicate at the end doesn't settle that: it could be nested.
			if (
				(found.when && ENGLISH_INVERSION.test(clause)) ||
				(found.wenn && GERMAN_INVERSION.test(clause))
			) {
				// "When did it finish, can you tell me?" asks too. A bare
				// "…, tell me" without a question mark stays ambiguous.
				const asks =
					then === "tell"
						? /\?$/.test(syntax)
						: found.when &&
							kind === "tell" &&
							(/\?$/.test(syntax) ||
								!ONLY_TELL.test(withoutOpeners(unpolite(tail!))));
				return asks ? ("question" as const) : ("clarify" as const);
			}
			if (task && ONLY_POLITENESS.test(task)) return undefined;
			const range = match.indices!.groups!;
			const until = said.slice(...range.until!);
			if (then) return { until, then };
			return {
				until,
				then:
					kind === "tell" || kind === "stop"
						? kind
						: { task: said.slice(...range.task!) },
			} satisfies WatchRequest;
		}
		return undefined;
	};
	const marked = markBoundary(syntax);
	const intent =
		find(tells, syntax, "tell") ??
		find(stops, syntax, "stop") ??
		find(unpunctuatedCompletion, syntax, undefined, true) ??
		(marked && find(nexts, marked));
	if (intent) return intent;
	if (/^when /i.test(syntax) && ENGLISH_INVERSION.test(syntax.slice(5)))
		return "question";
	// Without a delimiter, the end of a spoken condition is not known.
	return "clarify";
}

/** The wait that this whole sentence asks for, if it can be armed. */
export function watchRequest(text: string): WatchRequest | undefined {
	const intent = watchIntent(text);
	return typeof intent === "object" ? intent : undefined;
}

/**
 * The task for the screen planner. It answers "done: …", "wait: …" or
 * "blocked: …"; an action in its answer is never carried out.
 */
export const watchQuestion = (until: string) =>
	`Only look at this picture. Do not act. The person waits for this: ${JSON.stringify(until)}. ` +
	"Return done with one short sentence about what you see if the picture clearly shows that it has happened. " +
	"Return wait if it has not happened yet or you are not sure. " +
	"Return blocked with the reason only if no picture of this screen could ever show it.";

export type WatchEnd =
	/** It happened. `text` says what the picture shows. */
	| { type: "seen"; text: string }
	/** This cannot be seen on the screen, so nothing is being watched. */
	| { type: "cannot"; text: string }
	| { type: "time" }
	| { type: "failed" }
	| { type: "stopped" };

/** What to tell the person at the end. */
export function watchResult(end: WatchEnd, until: string): string {
	switch (end.type) {
		case "seen":
			return end.text || `Done: ${until}.`;
		case "cannot":
			return end.text || "I can't see that on the shared screen.";
		case "time":
			return `I stopped watching. I did not see this yet: ${until}.`;
		case "failed":
			return "I stopped watching because I could not check the screen. Try again.";
		case "stopped":
			return "Stopped watching.";
	}
}

export interface WatchInput<Picture> {
	until: string;
	/** A small copy of the shared picture; nothing while it is not visible. */
	glance: () => Glance | undefined;
	/** The picture for the model. Taken together with the small copy. */
	picture: () => Picture;
	/** Asks the screen planner `watchQuestion(until)` and gives its message. */
	look: (
		question: string,
		picture: Picture,
		signal: AbortSignal,
	) => Promise<string | undefined>;
	/** The line to show, next to a Stop button, for as long as it watches. */
	show: (line: string) => void;
	minutes?: number;
	signal?: AbortSignal;
	/** Replaced by tests. */
	now?: () => number;
	wait?: (ms: number) => Promise<void>;
}

const LONGEST_MINUTES = 30;
const EVERY_MS = 250;
const QUIET_MS = 1_000;
/** A page that keeps moving is looked at anyway after this. */
const SETTLES_WITHIN_MS = 4_000;
/** Ignore up to eight levels of noise in each of two glances. */
const WATCH_DIFFERENCE = 17;
const NEWS_POINTS = 2;
/** A dialog or a new page, not only a number that counts up. */
const LARGE = 0.005;
/** Questions saved up while nothing changes. */
const SAVED = 6;
/** A new one every so often: at most 66 in half an hour. */
const NEXT_QUESTION_MS = 30_000;
/** Small changes leave these for a large one. */
const FOR_LARGE = 3;
const REMEMBERED = 12;

const watchDifference = (a: Glance, b: Glance) =>
	changedPoints(a, b, undefined, WATCH_DIFFERENCE);

export function macWatch<Picture>(input: WatchInput<Picture>) {
	const now = input.now ?? (() => performance.now());
	const pause =
		input.wait ?? ((ms: number) => new Promise((go) => setTimeout(go, ms)));
	const controller = new AbortController();
	const signal = input.signal
		? AbortSignal.any([controller.signal, input.signal])
		: controller.signal;
	const stopped = new Promise<void>((go) => {
		if (signal.aborted) go();
		signal.addEventListener("abort", () => go(), { once: true });
	});
	const minutes = Math.min(input.minutes ?? LONGEST_MINUTES, LONGEST_MINUTES);

	let begin: (watching: boolean) => void = () => {};
	const begun = new Promise<boolean>((resolve) => (begin = resolve));

	async function run(): Promise<WatchEnd> {
		const started = now();
		const deadline = started + minutes * 60_000;
		/** Pictures the model already answered "not yet" to. */
		const answered: Glance[] = [];
		let questions = SAVED;
		let counted = started;
		let before: Glance | undefined;
		let changedAt: number | undefined;
		let knownSince: number | undefined;
		let stillSince = started;
		let settleMs = QUIET_MS;
		let failures = 0;
		let line = "";
		const show = (visible: boolean) => {
			const left = Math.max(1, Math.ceil((deadline - now()) / 60_000));
			const next = visible
				? `Watching for: ${input.until} · ${left} min left`
				: "Waiting to see the shared window again";
			if (next !== line) input.show((line = next));
		};

		while (!signal.aborted) {
			const at = now();
			if (at >= deadline) return { type: "time" };
			questions = Math.min(
				SAVED,
				questions + (at - counted) / NEXT_QUESTION_MS,
			);
			counted = at;

			const seen = input.glance();
			show(Boolean(seen));
			let change = Infinity;
			if (seen) {
				// Something that only blinks goes back to a picture that is known.
				for (const known of answered) {
					change = Math.min(change, watchDifference(known, seen));
					if (change < NEWS_POINTS) break;
				}
			}
			if (!seen || change < NEWS_POINTS) {
				changedAt = undefined;
				knownSince = seen ? (knownSince ?? at) : undefined;
			} else {
				if (changedAt === undefined) {
					changedAt = stillSince = at;
					// Confirm quickly after a quiet screen, but don't spend a
					// question on every stable phase of ongoing motion.
					settleMs =
						knownSince !== undefined && at - knownSince > QUIET_MS
							? EVERY_MS
							: QUIET_MS;
				} else if (before && watchDifference(before, seen) >= NEWS_POINTS) {
					stillSince = at;
				}
				knownSince = undefined;
				const calm = at - stillSince >= settleMs;
				const large = change >= seen.light.length * LARGE;
				if (
					!answered.length ||
					((calm || at - changedAt >= SETTLES_WITHIN_MS) &&
						questions >= (large ? 1 : FOR_LARGE + 1))
				) {
					questions--;
					const said = await Promise.race([
						input
							.look(watchQuestion(input.until), input.picture(), signal)
							.catch(() => undefined),
						stopped,
					]);
					if (signal.aborted) break;
					if (said === undefined) {
						if (++failures === 3) return { type: "failed" };
						changedAt = undefined;
						await Promise.race([pause(failures * 5_000), stopped]);
						continue;
					}
					failures = 0;
					const [, answer, text = ""] =
						/^(done|blocked):\s*(.*)$/s.exec(said) ?? [];
					if (answer === "done") return { type: "seen", text };
					// Later pictures can be unclear without ending the wait.
					if (answer === "blocked" && !answered.length)
						return { type: "cannot", text };
					begin(true);
					answered.push(seen);
					if (answered.length > REMEMBERED) answered.shift();
					changedAt = undefined;
				}
			}
			before = seen;
			await Promise.race([pause(EVERY_MS), stopped]);
		}
		return { type: "stopped" };
	}

	return {
		/** True after the first look, if there is something to wait for. */
		begun,
		/** Settles once, whatever ended it. */
		ended: Promise.resolve()
			.then(run)
			.finally(() => begin(false)),
		stop: () => controller.abort(),
	};
}
