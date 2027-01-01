import { keyCommand } from "./mac-commands";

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

const AFTER =
	/^(?:and then|then|and|also|next|after that|afterwards|und dann|dann|und|danach|anschließend|außerdem|als nächstes)[,:]? \S/;
const NO =
	/^(?:no|nope|don't|do not|don't do (?:it|that)|not now|never mind|wait|hold on|enough|nein|nee|nicht|nicht jetzt|lass das|warte|warte mal|genug|vergiss es)$/;

const plain = (text: string) =>
	text
		.normalize("NFC")
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/[.!?…]+$/u, "")
		.replace(/\s+/g, " ")
		.trim();

export function macTurn(text: string): MacTurn {
	const said = plain(text);
	if (NO.test(said)) return "stop";
	// "Next tab" is a new command, even when a review is still open.
	return AFTER.test(said) && !keyCommand(text) ? "after" : "replace";
}

/** The last result can explain a reference without becoming a new request. */
export function refersToPriorTurn(text: string): boolean {
	return /\b(?:(?:that|this|the (?:last|previous)) (?:result|answer|number|summary)|(?:that|it) again|(?:das|dieses|das letzte|das vorige) ergebnis|noch einmal)\b/u.test(
		plain(text),
	);
}

const STOP_WATCHING =
	/^(?:please )?(?:(?:stop|quit|cancel) (?:watching|waiting|looking|the watch)(?: (?:for )?(?:it|that|this))?|(?:hör auf|hör bitte auf|aufhören) zu (?:beobachten|warten|schauen)|nicht mehr (?:beobachten|warten)|beobachten (?:stoppen|beenden))$/;

/** Ends only the watching. A task on the screen goes on. */
export const stopsWatching = (text: string) => STOP_WATCHING.test(plain(text));

/** The same words, whatever punctuation the recognizer added at the end. */
export const spokenWords = (text: string) =>
	plain(text)
		.replace(/[\p{P}\s]+/gu, " ")
		.trim();

/** Only explicit corrections and continuations inherit unfinished work. */
export function spokenRedirect(text: string) {
	if (macTurn(text) === "after") return "continue";
	if (
		/^(?:actually|instead|no|i meant|nein|stattdessen|ich meinte)[,:]? .+/u.test(
			plain(text),
		) ||
		refersToPriorTurn(text)
	)
		return "correct";
}
