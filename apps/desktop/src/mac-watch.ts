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
			if (changedPoints(baseline, sample.glance, region) > 0)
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
const NEXT = [
	["wait until", "(?:,? (?:and )?then|,)"],
	[WHEN, "(?:, then| then|,)"],
	["warte,? bis", "(?:,? (?:und )?dann|,)"],
	[WENN, "(?:, dann| dann|,)"],
	[AFTER, "(?:, then| then|,)"],
	[NACHDEM, "(?:, dann| dann|,)"],
];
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
const nexts = whole(
	NEXT.map(([prefix, split]) => `${prefix} (?<until>.+?)${split} (?<task>.+)`),
);
const unpunctuatedCompletion = whole(
	[WHEN, WENN, AFTER, NACHDEM].map(
		(prefix) => `${prefix} (?<until>${TASK_COMPLETION}) (?<task>.+)`,
	),
);
const watchPrefixes = [...TELL, ...STOP, ...NEXT.map(([prefix]) => prefix)].map(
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
			const kind = tail && taskKind(tail);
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
	const intent =
		find(tells, "tell") ??
		find(stops, "stop") ??
		find(nexts) ??
		find(unpunctuatedCompletion, undefined, true);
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
const EVERY_MS = 1_000;
/** A page that keeps moving is looked at anyway after this. */
const SETTLES_WITHIN_MS = 4_000;
/** One changed digit of a small number is two points. */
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
			// Something that only blinks goes back to a picture that is known.
			const change = seen
				? Math.min(
						Infinity,
						...answered.map((known) => changedPoints(known, seen)),
					)
				: 0;
			if (!seen || change < NEWS_POINTS) changedAt = undefined;
			else {
				changedAt ??= at;
				const calm = before && changedPoints(before, seen) < NEWS_POINTS;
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
