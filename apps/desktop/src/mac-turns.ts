import {
	ASKS_FOR,
	beginsStop,
	ending,
	endsHere,
	keepsOn,
	NEGATED,
	named,
	POLITE_QUESTION,
	QUOTED,
	SPEAKER,
} from "./mac-cancel";
import { WORK_EXECUTOR_LABELS } from "@tedix/api-contract/utils/work-executor-label";
import { keyCommand, once, withoutAddress } from "./mac-commands";
import { startsScreenAction } from "./mac-watch";

/**
 * What new words mean while a task is still running. The rules follow
 * LocalDive's session/duplex.py and voice/commands.py (Apache-2.0, revision
 * 06b0ed2): the newest request wins, unless it says that it comes afterwards.
 */
export type MacTurn =
	/** Do this once the running task is finished. */
	| "after"
	/** Stop the running task and do nothing else. */
	| "stop"
	/** Stop the running task, then do this. */
	| "replace";

// A recognizer may end the sentence right after the opening word.
const AFTER =
	/^(?:and then|then|and|also|next|after that|afterwards|und dann|dann|und|danach|anschließend|außerdem|als nächstes)[,.;:!…—–-]* (?=\S)/;
const CORRECTION_LEAD =
	/^(?:actually|instead|no|i meant|nein|stattdessen|ich meinte)[,.;:!…—–-]* \S/;
const DROP_VERB =
	"(?:forget|skip|ignore|disregard|omit|exclude|leave out|vergiss|überspringe?)";
const DROP_PARTICIPLE =
	"(?:forgetting|skipping|ignoring|disregarding|omitting|excluding|leaving out)";
const DROP = `${DROP_VERB} \\S|leav(?:e|ing) [^,;:.!?…—–]+? out\\b`;
// Dropping an object rules out appending it, without making a bare spoken
// "skip it" a correction that inherits prior task context.
const CORRECTION = new RegExp(`${CORRECTION_LEAD.source}|^(?:${DROP})`, "u");
/** Opens a correction and asks for nothing by itself. */
const LEAD_IN =
	/^(?:actually|instead|i meant|nein|stattdessen|ich meinte|ok|okay|hey)$/;

const TURN_PREAMBLE =
	/^(?:(?:ok(?:ay)?|alright|now|jetzt|gut|bitte|please|oh|ah|ach)[,.;:!…—–-]* )+/u;
const ADDITIVE_ADVERB =
	"(?:also|additionally|in addition|auch|außerdem|ebenfalls|obendrein|zusätzlich)";
const ADDITIVE_OPENER = `${ADDITIVE_ADVERB}|further(?:more)?|moreover|plus|(?:besides|on top of) (?:that|this)`;
const JOINED_REQUEST = new RegExp(
	`^(?:(?:and(?! then\\b)|und(?! dann\\b)|${ADDITIVE_OPENER})[,.;:!…—–-]* )+`,
	"iu",
);

/** An addition can introduce a separate request without saying when it runs. */
export const withoutAdditiveOpener = (text: string) =>
	text.replace(JOINED_REQUEST, "");

// A sequencing adjunct can introduce the request or follow its verb.
// "Im Anschluss an ..." supplies its own reference, rather than the prior turn.
const ORDER_ADJUNCT = String.raw`(?:finally|zuletzt|im anschluss(?! an\b))`;
const STEP_ADJUNCT =
	"(?:as|for) (?:an (?:extra|additional)|a final|the (?:next|last|final)) step";
const ADDITIVE_LEAD = new RegExp(
	`^(?:${ADDITIVE_OPENER}|${ORDER_ADJUNCT}|${STEP_ADJUNCT}|(?:right |immediately )?after(?: this)?)[,.;:!…—–-]* `,
	"u",
);
// German "noch" can mean "still" or "again" rather than adding an object.
// "On top of that" inside a command needs a pause to distinguish it from a location.
const ADDITIVE_MIDDLE = new RegExp(
	String.raw`^(?:(?:please|bitte)[, ]+)?(?:(?:${ADDITIVE_ADVERB}|${ORDER_ADJUNCT}|noch(?! (?:einmal|mal|immer)\b))[, ]+|on top of that, )+`,
	"u",
);
const ADDITIVE_END = new RegExp(
	String.raw`[ ,]+(?:${ADDITIVE_ADVERB}|too|as well|noch(?: dazu)?|dazu|on top of that)(?=$|[,; ]+(?:and then|then|und dann|danach)\b)`,
	"u",
);
// Distinguish additions from location ("beside") and manner ("as well as you can").
const ADDITIVE_COMPLEMENT =
	/ (?:in addition to |as well as (?!(?:you (?:can|could)|possible)\b)|besides |along with (?=(?:it|that|this|them)\b))\S/u;
const POLITE_ASIDE = /^(?:if (?:you (?:can|could)|possible))[,;] /u;
const TRAILING_ASIDE = /[,;] if (?:you (?:can|could)|possible)$/u;
const GERUND_REQUEST = /^mind /u;
const FOLLOW_BY = /^follow (?:that|this|it) (?:up )?by /u;
const INFINITIVE_REQUEST = /^make sure to /u;
const ENGLISH_WISH = new RegExp(
	String.raw`^i (?<addition>${ADDITIVE_ADVERB} )?(?:want |would like )|^i'd (?<contractedAddition>${ADDITIVE_ADVERB} )?like `,
	"u",
);
const GERMAN_FRONTED_OBJECT =
	/^(?:der|die|das|den|dem|ein(?:e|en|em)?|diesen?|diese[msr]?|es|sie|ihn|ihm)\b/u;
const TARGET_NAME =
	/(?:^| )(?:(?:label(?:l)?ed|named|called|namens|beschriftet mit|with (?:the )?(?:label|name)|mit (?:dem namen|der beschriftung)) )/u;
const QUOTED_TARGET_NAME = new RegExp(`${TARGET_NAME.source}""`, "gu");
const NEGATIVE_TARGET = "(?:not|never|nicht|nie|niemals)";
const CONTRAST = "(?:but|aber|jedoch)";
const CLAUSE_BREAK = "[,;:.!?…—–]";
const CONTRAST_BREAK = `(?:${CLAUSE_BREAK} *(?:${CONTRAST} )?| ${CONTRAST} )`;
const DEFINITE_OBJECT =
	'(?:(?:the|this|that|these|those) \\S|it\\b|them\\b|"")';
// A negative after a contrast rejects a target. A time condition ("not until
// …") or an extension ("not only …") does not reject the earlier request.
const REPLACEMENT = new RegExp(
	[
		String.raw`^(?:${NEGATIVE_TARGET}|instead|stattdessen)\b`,
		"(?:^| )(?:(?:instead of|rather than|in place of|anstelle|anstatt|statt) |(?:instead|stattdessen)$)",
		`(?:${CLAUSE_BREAK} *| )(?:but rather|sondern) `,
		String.raw`${CONTRAST_BREAK}${NEGATIVE_TARGET} (?!(?:only|just|nur|bloß|until|before|yet|bis|bevor)\b)\S`,
		` ${NEGATIVE_TARGET} (?:the|that|this|den|der|die|das|diesen|diese|dieses) `,
		`(?:${CONTRAST_BREAK}| (?:and|und) )(?:${DROP}|${DROP_PARTICIPLE} \\S)`,
		// A target can be omitted; "without scrolling" just says how to act.
		`(?:${CLAUSE_BREAK} *| )(?:without|${DROP_PARTICIPLE}) ${DEFINITE_OBJECT}`,
	].join("|"),
	"u",
);
const GERMAN_REQUEST =
	/^(?:(?:kannst|könntest|würdest) du|(?:können|könnten|würden) sie) /u;

/** "[BLANK_AUDIO]" or "(wind blowing)": a recognizer naming a sound. */
const NOTE = String.raw`\[[^[\]]*\]|\([^()]*\)|\*[^*]*\*|♪`;
const SOUND_NOTES = new RegExp(NOTE, "gu");
const LEADING_NOTE = new RegExp(`^(?:${NOTE})`, "u");
/** The next piece closes the note at the start, even if words follow it. */
export const closesOpenNote = (text: string) => LEADING_NOTE.test(text);
/** Notes, or what closes one, at either end of a piece of transcript. */
const EDGE_NOTES = new RegExp(
	String.raw`^(?:\s*(?:${NOTE}|[\])]))+|(?:(?:${NOTE})\s*)+$`,
	"gu",
);
/**
 * A note that is begun and not closed, from its first opening on. Neither more
 * words nor another opening ends it; only its own closer does.
 */
const OPEN_NOTE = /\[[^\]]*$|\([^)]*$|\*[^*]*$/u;
/** A note that may be the person's own "stop" is read as words. */
function notedStop(text: string) {
	const inside = /^\s*[[(*]([^[\]()*]+)[\])*]\s*$/u.exec(text)?.[1];
	return !!inside && !!endsHere(inside.replace(/[.!\s]+$/u, ""));
}

/**
 * Reads a piece of a live transcript, which may end in the middle of a note:
 * "[noi", then "se]". `said` leaves out the notes at its ends, `open` is the
 * unfinished one to put before the next piece, and `note` means that nothing
 * else was in it. A "stop" is never held back as part of a note.
 */
export function readPiece(text: string) {
	let said = text;
	let open = "";
	const at = OPEN_NOTE.exec(
		text.replace(SOUND_NOTES, (note) => " ".repeat(note.length)),
	)?.index;
	if (at !== undefined) {
		const inside = text.slice(at + 1);
		const stop = macHeard(inside) === "stop";
		said = text.slice(0, at) + (stop ? inside : "");
		if (!stop) open = text.slice(at);
	}
	if (!notedStop(said)) said = said.replace(EDGE_NOTES, "");
	return { said, open, note: !said.trim() && said !== text };
}

function withoutSoundNotes(text: string) {
	if (notedStop(text)) return text.replace(/[[\]()*]/g, " ");
	const words = text.replace(SOUND_NOTES, " ");
	return /[\p{L}\p{N}]/u.test(words) ? words : "";
}

const plain = (text: string) =>
	withoutSoundNotes(text)
		.normalize("NFC")
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/\s+/g, " ")
		.trim()
		// A sentence split by the recognizer starts or ends with its punctuation.
		.replace(/^[\s,.;:!?…—–-]+|[\s,.;:!?…—–-]+$/gu, "");

/** Quoted words are text to write, not a word about the task. */
const unquoted = (said: string) => said.replace(QUOTED, '""');

/**
 * Control Mac's own name in front of what is said to it. A recognizer may add
 * nothing after it: "Tedi stop".
 */
const SELF =
	/^(?:(?:(?:hey|ok|okay) )?(?:tedix|tedi)|(?:hey|ok|okay) (?:teddics|tedx))(?: |$)/;

/** Said around a call-off. Alone it calls nothing off. */
const POLITENESS =
	/^(?:please|bitte|thanks|thank you|danke(?: schön| dir)?|(?:can|could|will|would) you(?: please)?)$/;
const ends = (clause: string) =>
	endsHere(once(withoutAddress(clause))) ?? endsHere(clause);

const clausesOf = (said: string) =>
	said
		.split(/[,.;:!?…—–]+| - /u)
		.map((clause) => clause.trim().replace(SELF, ""))
		.filter((clause) => clause && !POLITENESS.test(clause));

/**
 * Whether the sentence only calls the task off, clause by clause: "No, stop."
 * stops like "Stop.", while "No, the blue one." asks for something.
 */
function calledOff(said: string): "stop" | "cancel" | undefined {
	const whole = ends(said);
	if (whole) return whole;
	const clauses = clausesOf(said);
	let off: ReturnType<typeof ends>;
	for (const clause of clauses) {
		const end = ends(clause);
		if (!end && !LEAD_IN.test(clause)) return;
		if (end || off) off = end ?? "cancel";
	}
	return off;
}

/** Who a job may be meant for, also by the first word: "Claude". */
const AGENTS = Object.values(WORK_EXECUTOR_LABELS).flatMap((label) => [
	label,
	label.split(" ", 1)[0]!,
]);

/** Thanks alone takes nothing back. */
const THANKS = /(?<![\p{L}])(?:thanks?|danke?|cheers|merci)(?![\p{L}])/u;
/** A colloquial withdrawal needs both a withdrawal verb and a back-reference. */
const WITHDRAW_BACK_REFERENCE =
	/^(?:(?:no|nein|just|einfach) )*(?:scratch|scrap|chuck|disregard|streich(?:e|t)?) (?:(?:just|einfach|mal|doch) )*(?:(?:all of )?(?:it|that|this)|everything|the (?:whole )?thing|es|das|alles)(?: (?:all|again|then|now|wieder))*$/u;
/** Names something else to do in place of the request. */
const REPLACES =
	/(?<![\p{L}])(?:instead|rather|another|other|stattdessen|sondern|andere[nrs]?)(?![\p{L}])/u;
/** Work on what is there. "Send it" adds to a request. */
const MORE_WORK =
	/^(?:send|submit|delete|save|print|share|confirm|run|play|start|undo|sende|schick|lösche?|speichere?|drucke?|teile)(?![\p{L}])/u;

// A generic object refers to the pending request. A named object could be
// something on the screen and must go to the planner.
const REQUEST_NOUN = "(?:request|command|task|mission|instruction)";
const PRIOR_REQUEST = `(?:it|that|this|(?:(?:the|that|this|my|our) )?(?:whole |last |previous |earlier )?${REQUEST_NOUN})`;
const GERMAN_REQUEST_NOUN =
	"(?:kommando|befehl|auftrag|anweisung|anfrage|bitte|gesagte)";
const GERMAN_PRIOR_REQUEST = `(?:das|es|(?:das|den|die|mein(?:e|en)?) (?:(?:letzt|vorig|vorherig|früher)(?:e|en) )?(?:${GERMAN_REQUEST_NOUN}|sache))`;
const SET_ASIDE = "(?:forget|ignore|disregard)";
const WITHDRAWAL = new RegExp(
	`^(?:${[
		`(?:bin|discard|retract|withdraw|abort|${SET_ASIDE}) ${PRIOR_REQUEST}`,
		`(?:take|pull|walk|roll) ${PRIOR_REQUEST} back`,
		`(?:vergiss|ignoriere?) ${GERMAN_PRIOR_REQUEST}`,
		`(?:nimm (?:bitte )?${GERMAN_PRIOR_REQUEST}|ich nehme ${GERMAN_PRIOR_REQUEST}|${GERMAN_PRIOR_REQUEST} nehme ich|${GERMAN_PRIOR_REQUEST}|${GERMAN_REQUEST_NOUN})(?: bitte)? zurück`,
	].join("|")})$`,
	"u",
);
const RESTART = /^zurück (?:(?:auf|zum) |an den )(?:anfang|beginn|start)$/u;

// Rejecting a choice is different from naming another one.
const REJECTION = new RegExp(
	`^(?:(?:(?:that|this|it) (?:was|is) |(?:that's|it's) )?(?:a |the )?(?:wrong|incorrect|mistaken)(?: (?:one|choice|answer|${REQUEST_NOUN}))?|(?:(?:das|es) (?:war|ist) )?(?:falsch|verkehrt)|(?:too|zu) (?:late|spät))$`,
	"u",
);
const DISMISSAL =
	/^(?:let (?:it|that|this) (?:go|drop)|(?:ist )?schon gut|(?:ist )?egal|lass(?:t|en)? (?:(?:das|es|gut|mal|doch|einfach) )*(?:sein|stecken|bleiben))$/u;
// These negatives describe the need for the work, not whether to call it off.
const NO_LONGER_NEEDED =
	/^(?:(?:(?:it|that|this) is )?(?:no longer (?:needed|necessary)|not (?:needed|necessary) (?:anymore|any longer))|(?:(?:das|es) ist )?nicht mehr (?:nötig|notwendig|erforderlich)|(?:ich brauch(?:e)? (?:das|es)|(?:das|es) brauch(?:e)? ich) nicht mehr)$/u;
const HESITATION =
	/^(?:wait(?: a (?:second|moment))?|hang (?:on|tight)|hold (?:on|still|(?:your )?horses)|warte(?: mal| kurz)?)$/u;

// A report of what the speaker just said is also a reference, even when
// the words "it" or "that" are absent. A report with a payload is not.
const SPEECH_REPORT = "(?:i|we) (?:(?:just|already) )?";
const RETRACT_SPEECH = new RegExp(
	`^(?:${SET_ASIDE} (?:what )?${SPEECH_REPORT}(?:said|asked|requested)(?: (?:anything|that|for))?|pretend ${SPEECH_REPORT}(?:didn't|did not|never) (?:say|ask|request)(?: (?:anything|that))?)$`,
	"u",
);
const RETRACTION_NEGATOR = /^(?:don't|do not|never) |(?:^| )nicht(?= |$)/u;
function negatedRetraction(clause: string) {
	const affirmative = clause.replace(RETRACTION_NEGATOR, "").trim();
	return (
		affirmative !== clause &&
		(WITHDRAWAL.test(affirmative) ||
			WITHDRAW_BACK_REFERENCE.test(affirmative.replace(TURN_PREAMBLE, "")) ||
			DISMISSAL.test(affirmative) ||
			HESITATION.test(affirmative) ||
			RETRACT_SPEECH.test(affirmative))
	);
}
const CALLOFF_ASIDE =
	/^(?:(?:oh|ah|ach|oops|ups|um|uh|äh|ähm|sorry|bitte|please)(?: |$))+/u;
const callOffClause = (part: string) =>
	part.replace(CALLOFF_ASIDE, "").replace(/ (?:please|bitte)$/u, "");

/**
 * Whether words said after a request may take it back. A pronoun identifies
 * what the person means; the rest of the clause must indicate a withdrawal,
 * refusal or rejection. An action on the same object is still a request.
 */
export function mayCallOff(text: string): boolean {
	const said = plain(text);
	// Quoted words are text to write, and a question takes nothing back.
	// "And then send it" says that it adds to the request.
	if (
		said.search(QUOTED) >= 0 ||
		text.includes("?") ||
		AFTER.test(said) ||
		keptOn(said, true)
	)
		return false;
	let off = false;
	/** Something was named: "the blue one, not that" says which. */
	let something = false;
	for (const part of clausesOf(said)) {
		const clause = callOffClause(part);
		if (!clause || negatedRetraction(clause)) continue;
		const names = named(clause);
		const refuses = NEGATED.test(clause);
		if (!refuses) {
			// "Click it", "instead the plum": an action or a replacement.
			if (
				startsScreenAction(clause) ||
				MORE_WORK.test(clause) ||
				REPLACES.test(clause)
			)
				return false;
			if (THANKS.test(clause)) continue;
		}
		const end = ending(clause);
		const few = names.length <= 1;
		const takesBack =
			(!!end && end.what !== "watch") ||
			((!something || off) &&
				(WITHDRAWAL.test(clause) ||
					RESTART.test(clause) ||
					REJECTION.test(clause) ||
					DISMISSAL.test(clause) ||
					NO_LONGER_NEEDED.test(clause) ||
					HESITATION.test(clause) ||
					RETRACT_SPEECH.test(clause))) ||
			(!something && refuses && few) ||
			(!something &&
				WITHDRAW_BACK_REFERENCE.test(clause.replace(TURN_PREAMBLE, ""))) ||
			(names.length > 0 &&
				SPEAKER.test(clause) &&
				!ASKS_FOR.test(clause) &&
				!CORRECTION_LEAD.test(clause) &&
				!/^(?:i mean|ich meine)(?![\p{L}])/u.test(clause));
		if (takesBack) off = true;
		// Something named after a call-off replaces what was called off.
		else if (off && names.length) return false;
		// "Schon gut, vergiss es" has a word to spare before; a detail has more.
		else if (!few) return false;
		something ||= names.length > 0;
	}
	return off;
}

/** Every clause says that something is to go on: "No, don't stop." */
function keptOn(said: string, includeCallOffs = false) {
	const continues = (clause: string) =>
		keepsOn(clause, AGENTS, includeCallOffs);
	// A comma before the object can be part of a single negated request.
	if (continues(withoutAddress(said))) return true;
	const clauses = clausesOf(said);
	return (
		clauses.some(continues) &&
		clauses.every(
			(clause) =>
				continues(clause) ||
				LEAD_IN.test(clause) ||
				/^(?:no|nope|nein|nee)$/.test(clause),
		)
	);
}

function actionObject(request: string) {
	const addressed = withoutAddress(request);
	const action = addressed
		.replace(POLITE_QUESTION, "")
		.replace(TURN_PREAMBLE, "")
		.replace(TRAILING_ASIDE, "");
	const wish = ENGLISH_WISH.exec(action);
	const body = action.slice(wish?.[0].length ?? 0);
	const beforeVerb = body.replace(ADDITIVE_MIDDLE, "");
	const follow = FOLLOW_BY.exec(beforeVerb)?.[0];
	const gerund =
		!!follow ||
		(POLITE_QUESTION.test(addressed) && GERUND_REQUEST.test(beforeVerb));
	const verbPhrase = follow
		? beforeVerb.slice(follow.length)
		: beforeVerb.replace(gerund ? GERUND_REQUEST : INFINITIVE_REQUEST, "");
	const bare = verbPhrase.replace(ADDITIVE_MIDDLE, "");
	const fronted = !!follow || beforeVerb !== body || bare !== verbPhrase;
	const german =
		GERMAN_REQUEST.test(addressed) || GERMAN_FRONTED_OBJECT.test(bare);
	let verb: string;
	let object: string;
	let tapping = false;
	if (wish) {
		// A passive request puts the verb after its target; modifiers can follow it.
		const passive = /^(.*) (\p{L}+ed)(?=$|[ ,])/u.exec(bare);
		if (!passive) return;
		verb = englishActionStem(passive[2]!, /ed$/u);
		object = passive[1]! + bare.slice(passive[0].length);
	} else if (german) {
		// A German modal or fronted object puts the infinitive last.
		const infinitive = /^(.*) (\p{L}+en)$/u.exec(bare);
		if (!infinitive) return;
		object = infinitive[1]!;
		verb = infinitive[2]!.replace(/^(?:an|auf|aus|ein|zu)/u, "").slice(0, -2);
		tapping = infinitive[2] === "antippen";
	} else {
		const head = /^(?:double[- ](?=(?:click|tap)\b))?(\p{L}+)[, ]+/u.exec(bare);
		if (!head) return;
		verb = head[1]!;
		if (gerund) verb = englishActionStem(verb, /ing$/u);
		object = bare.slice(head[0].length);
		if (/^(?:klick|tipp)e?$/u.test(verb) && object.endsWith(" an")) {
			object = object.slice(0, -3);
			tapping = verb.startsWith("tipp");
		}
	}
	// The contents of a dictation are payload. "Tippe auf …" names a target.
	if (/^(?:type|enter|write|say|dictate|gib|schreibe?|sage?)$/u.test(verb))
		return;
	if (
		/^tippe?$/u.test(verb) &&
		!tapping &&
		!/^auf /u.test(object.replace(ADDITIVE_MIDDLE, ""))
	)
		return;
	return {
		object,
		screen: startsScreenAction(verb) || /^(?:nimm|markiere?)$/u.test(verb),
		fronted:
			fronted || !!(wish?.groups?.addition || wish?.groups?.contractedAddition),
	};
}

function englishActionStem(word: string, ending: RegExp) {
	const stem = word.replace(ending, "");
	// Clicked, closed and tapping have different spellings before the ending.
	return (
		[stem, `${stem}e`, stem.replace(/(\p{L})\1$/u, "$1")].find(
			startsScreenAction,
		) ?? word
	);
}

// An ordering modifier overrides an additive conjunction. Keep the request
// unresolved instead of telling the planner to run it after the pending work.
const ORDER_BEFORE =
	/(?:^|[,; ]+)(?:before (?:that|this|it)\b|(?:first|zuerst)(?=$|[,;:]))/u;

function additiveTurn(request: string): "after" | "replace" | undefined {
	const sequence = AFTER.exec(request)?.[0];
	const clause = request
		.slice(sequence?.length ?? 0)
		.replace(TURN_PREAMBLE, "");
	const lead = ADDITIVE_LEAD.exec(clause)?.[0];
	const action = clause
		.slice(lead?.length ?? 0)
		.replace(POLITE_ASIDE, "")
		.replace(TURN_PREAMBLE, "");
	if (CORRECTION.test(action)) return "replace";
	if (/^(?:first|before|zuerst|bevor)\b/u.test(action)) return;
	const parsed = actionObject(action);
	if (!parsed) return sequence ? "after" : undefined;

	// Explicitly named targets consume the unquoted words that follow them.
	// A quoted name has an end, so words after it are still part of the request.
	const modifiers = parsed.object
		.replace(QUOTED_TARGET_NAME, ' ""')
		.split(TARGET_NAME, 1)[0]!;
	const target = modifiers.replace(ADDITIVE_MIDDLE, "");
	// Exclusion applies even when we do not recognize the replacement verb.
	if (REPLACEMENT.test(target)) return "replace";
	if (ORDER_BEFORE.test(target)) return;
	if (
		sequence ||
		(parsed.screen &&
			target &&
			(lead ||
				parsed.fronted ||
				target !== modifiers ||
				ADDITIVE_END.test(target) ||
				ADDITIVE_COMPLEMENT.test(target)))
	)
		return "after";
}

function turnRelation(text: string): MacTurn | undefined {
	const said = plain(text);
	if (calledOff(said)) return "stop";
	const intent = additiveTurn(unquoted(said).replace(TURN_PREAMBLE, ""));
	// "Next tab" is a new command, even when a review is still open.
	return intent === "after" && keyCommand(text) ? undefined : intent;
}

export function macTurn(text: string): MacTurn {
	return turnRelation(text) ?? "replace";
}

/** No stated relation is different from a request that explicitly replaces one. */
export function pendingMacTurn(task: string, text: string) {
	// Keep the pending work on an exact repeat. Case and punctuation can be
	// part of a target or text to type, so don't normalize them for comparison.
	if (task.trim() === text.trim()) return "same";
	return turnRelation(text) ?? "unclear";
}

/** The last result can explain a reference without becoming a new request. */
export function refersToPriorTurn(text: string): boolean {
	return /\b(?:(?:that|this|the (?:last|previous)) (?:result|answer|number|summary)|(?:that|it) again|(?:das|dieses|das letzte|das vorige) ergebnis|noch einmal)\b/u.test(
		unquoted(plain(text)),
	);
}

/** Ends only the watching. A task on the screen goes on. */
export const stopsWatching = (text: string) =>
	ending(
		withoutAddress(
			withoutAddress(plain(text).replace(SELF, "")).replace(
				POLITE_QUESTION,
				"",
			),
		).replaceAll(",", ""),
	)?.what === "watch";

/** The same words, whatever punctuation the recognizer added at the end. */
export const spokenWords = (text: string) =>
	plain(text)
		.replace(/[\p{P}\s]+/gu, " ")
		.trim();

/** A short spoken action can use the earlier task to identify its object. */
export function spokenPronounAddition(text: string): boolean {
	if (text.includes("?")) return false;
	const clause = plain(text).replace(TURN_PREAMBLE, "");
	return (
		/^\p{L}+ (?:it|that|this|es|das)(?: (?:please|bitte))?$/u.test(clause) &&
		named(clause).length === 1 &&
		!mayCallOff(clause)
	);
}

/** Only explicit corrections and continuations inherit unfinished work. */
export function spokenRedirect(text: string) {
	if (macTurn(text) === "after") return "continue";
	if (CORRECTION_LEAD.test(plain(text)) || refersToPriorTurn(text))
		return "correct";
}

/** The recognizer closed the sentence. Trailing dots only mark a pause. */
export const sentenceClosed = (text: string) =>
	/(?<![.…])[.!?]["'”’»“)\]]*\s*$/u.test(text);

/**
 * The words stop in the middle of a Stop, as " St" before "op.": what came
 * before only calls off, and the last word can still grow into a Stop.
 */
export function startsStop(text: string) {
	if (sentenceClosed(text)) return false;
	const clauses = clausesOf(plain(text));
	const last = clauses
		.pop()
		?.replace(/^(?:please|bitte) /, "")
		.replace(POLITE_QUESTION, "")
		.replace(/^(?:(?:please|bitte|just|mal|einfach) )+/, "");
	return (
		!!last &&
		clauses.every((clause) => LEAD_IN.test(clause) || ends(clause)) &&
		beginsStop(last)
	);
}

/**
 * A negation or a dictation lead-in, such as "Please don't" or "Type the
 * word". A "stop" after a pause still belongs to it.
 */
export const leadsOn = (text: string) =>
	!sentenceClosed(text) &&
	/(?:^| )(?:don't|do not|not|never|type|write|say|enter|dictate|the (?:word|words|phrase|text)|nicht|nie|niemals|tippe|schreibe?|sage?|das wort|den text)$/u.test(
		plain(text),
	);

/**
 * A note that is not closed ends in "Stop.", as in "[noi Stop.". If the note
 * was a sound, that is a Stop; if its text is words, as in "(the bus stop.",
 * it is not. The transcript does not say which.
 */
export function stopInOpenNote(text: string) {
	const [before = "", ...notes] = ` ${text}`
		.replace(SOUND_NOTES, (note) => " ".repeat(note.length))
		.split(/(?=[[(*])/u);
	return notes.some(
		(note) =>
			OPEN_NOTE.test(note) &&
			sentenceClosed(note) &&
			[...note.matchAll(/\s+/gu)].some(({ index }) => {
				// A Stop is short, and a long note has no end of places to start one.
				if (note.length - index > 200) return false;
				const last = note.slice(index);
				return (
					macHeard(last) === "stop" &&
					!leadsOn(note.slice(1, index)) &&
					(macHeard(before) === "stop" || macHeard(before + last) === "stop")
				);
			}),
	);
}

/**
 * What the session controller does with a recognizer's whole sentence while a
 * task runs. A loud sound alone only holds an interruption; these words settle
 * it. The Stop button and Escape do not come through here and act at once.
 */
export type MacHeard =
	/** Nobody said anything. The task goes on. */
	| "noise"
	/** End the session now. */
	| "stop"
	/** Cancel the task and keep listening. */
	| "cancel"
	/** End only the watching. */
	| "stop_watching"
	/** Keep the task and do this once it is finished. */
	| "follow_up"
	/** Change the task, keeping the steps already done. */
	| "redirect"
	/**
	 * A new request, or talk that was not meant for Tedix: the words alone do
	 * not say which. Hold the task, and resume it if no new task starts.
	 */
	| "unclear";

export function macHeard(text: string): MacHeard {
	const words = plain(text);
	// A negated call-off asks for nothing, like a sound.
	if (!spokenWords(words) || keptOn(words)) return "noise";
	const off = calledOff(words);
	if (off) return off;
	if (stopsWatching(words)) return "stop_watching";
	const redirect = spokenRedirect(words);
	if (redirect) return redirect === "continue" ? "follow_up" : "redirect";
	return "unclear";
}

/** A finished local or typed turn while a screen request is waiting. */
export function macPendingHeard(text: string): MacHeard | "unsure_cancel" {
	const meant = macHeard(text);
	if (meant !== "unclear" && meant !== "redirect") return meant;
	const words = plain(text);
	const clauses = clausesOf(words).map(callOffClause).filter(Boolean);
	if (
		!text.includes("?") &&
		words.search(QUOTED) < 0 &&
		(keptOn(words, true) ||
			(clauses.some(negatedRetraction) &&
				clauses.every(
					(clause) => negatedRetraction(clause) || LEAD_IN.test(clause),
				)))
	)
		return "noise";
	// A job command belongs to Work, not to the pending screen request.
	if (clauses.some((clause) => ending(clause, AGENTS)?.what === "job"))
		return meant;
	return mayCallOff(text) ? "unsure_cancel" : meant;
}
