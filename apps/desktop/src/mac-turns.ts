import {
	keyCommand,
	macCommand,
	STOP_PHRASES,
	withoutAddress,
} from "./mac-commands";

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
	/^(?:and then|then|and|also|next|after that|afterwards|und dann|dann|und|danach|anschließend|außerdem|als nächstes)[,.;:!…—–-]* \S/;
const CORRECTION =
	/^(?:actually|instead|no|i meant|nein|stattdessen|ich meinte)[,.;:!…—–-]* \S/;
/** Opens a correction and asks for nothing by itself. */
const LEAD_IN =
	/^(?:actually|instead|i meant|nein|stattdessen|ich meinte|ok|okay|hey)$/;
const NO =
	/^(?:no|nope|don't|do not|don't do (?:it|that)|not now|never[ -]?mind|wait|hold on|enough|nein|nee|nicht|nicht jetzt|lass das|warte|warte mal|genug|vergiss es)$/;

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
/** A note that is begun and not closed. A longer run is read as words. */
const OPEN_NOTE = /[[(*][^[\]()*]{0,40}$/u;
/** A note that may be the person's own "stop" is read as words. */
const NOTED_STOP =
	/^\s*[[(*]\s*(?:stop|stopp|halt|cancel|abbrechen|no|nein|wait|warte)[.!]*\s*[\])*]\s*$/iu;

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
	if (!NOTED_STOP.test(said)) said = said.replace(EDGE_NOTES, "");
	return { said, open, note: !said.trim() && said !== text };
}

function withoutSoundNotes(text: string) {
	if (NOTED_STOP.test(text)) return text.replace(/[[\]()*]/g, " ");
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
const unquoted = (said: string) =>
	said.replace(/"[^"]*"|“[^”]*”|„[^“”]*[“”]|«[^»]*»/gu, '""');

/**
 * Control Mac's own name in front of what is said to it. A recognizer may add
 * nothing after it: "Tedi stop".
 */
const SELF =
	/^(?:(?:(?:hey|ok|okay) )?(?:tedix|tedi)|(?:hey|ok|okay) (?:teddics|tedx))(?: |$)/;

const isStopCommand = (said: string) =>
	macCommand(said, { apps: [] })?.type === "stop";

/** Said around a call-off. Alone it calls nothing off. */
const POLITENESS =
	/^(?:please|bitte|thanks|thank you|danke(?: schön| dir)?|(?:can|could|will|would) you(?: please)?)$/;
/** "Could you stop?" and "Kannst du bitte aufhören?" ask for a Stop. */
const ASKED =
	/^(?:(?:please|bitte) )?(?:(?:can|could|will|would) you|(?:kannst|könntest|würdest) du|(?:können|könnten|würden) sie)(?: (?:please|bitte|just|mal|einfach))*(?: |$)/;

/** A Stop, also when it is asked for as a favour. Nothing else may follow. */
function asksStop(clause: string) {
	const asked = clause.replace(ASKED, "");
	if (asked === clause) return isStopCommand(clause);
	// German puts these verbs last only in a question.
	return (
		isStopCommand(asked) ||
		/^(?:(?:das|es) )?(?:stoppen|aufhören|abbrechen|anhalten)$/.test(asked)
	);
}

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
	if (NO.test(said)) return "cancel";
	if (asksStop(said)) return "stop";
	const clauses = clausesOf(said);
	let off = false;
	for (const clause of clauses) {
		if (NO.test(clause) || asksStop(clause)) off = true;
		else if (!LEAD_IN.test(clause)) return;
	}
	if (off) return asksStop(clauses.at(-1)!) ? "stop" : "cancel";
}

export function macTurn(text: string): MacTurn {
	const said = plain(text);
	if (calledOff(said)) return "stop";
	// "Next tab" is a new command, even when a review is still open.
	return AFTER.test(said) && !keyCommand(text) ? "after" : "replace";
}

/** The last result can explain a reference without becoming a new request. */
export function refersToPriorTurn(text: string): boolean {
	return /\b(?:(?:that|this|the (?:last|previous)) (?:result|answer|number|summary)|(?:that|it) again|(?:das|dieses|das letzte|das vorige) ergebnis|noch einmal)\b/u.test(
		unquoted(plain(text)),
	);
}

const STOP_WATCHING =
	/^(?:(?:stop|quit|cancel) (?:watching|waiting|looking|the watch)(?: (?:for )?(?:it|that|this))?|(?:hör auf|aufhören),? zu (?:beobachten|warten|schauen)|nicht mehr (?:beobachten|warten)|beobachten (?:stoppen|beenden))$/;
/** "Could you stop watching?" asks for it too. */
export const POLITE_QUESTION =
	/^(?:(?:can|could|will|would) you|(?:kannst|könntest|würdest) du|(?:können|könnten|würden) sie) /i;

/** Ends only the watching. A task on the screen goes on. */
export const stopsWatching = (text: string) =>
	STOP_WATCHING.test(
		withoutAddress(
			withoutAddress(plain(text).replace(SELF, "")).replace(
				POLITE_QUESTION,
				"",
			),
		).replace(/,? (?:please|bitte),? /g, " "),
	);

/** The same words, whatever punctuation the recognizer added at the end. */
export const spokenWords = (text: string) =>
	plain(text)
		.replace(/[\p{P}\s]+/gu, " ")
		.trim();

/** Only explicit corrections and continuations inherit unfinished work. */
export function spokenRedirect(text: string) {
	if (macTurn(text) === "after") return "continue";
	if (CORRECTION.test(plain(text)) || refersToPriorTurn(text)) return "correct";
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
		?.replace(ASKED, "")
		.replace(/^(?:please|bitte) /, "");
	return (
		!!last &&
		clauses.every(
			(clause) => NO.test(clause) || LEAD_IN.test(clause) || asksStop(clause),
		) &&
		STOP_PHRASES.some((stop) => stop !== last && stop.startsWith(last))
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
	if (!spokenWords(words)) return "noise";
	const off = calledOff(words);
	if (off) return off;
	if (stopsWatching(words)) return "stop_watching";
	const redirect = spokenRedirect(words);
	if (redirect) return redirect === "continue" ? "follow_up" : "redirect";
	return "unclear";
}
