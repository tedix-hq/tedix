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

export function macTurn(text: string): MacTurn {
	const said = text
		.normalize("NFC")
		.toLowerCase()
		.replaceAll("’", "'")
		.replace(/[.!?…]+$/u, "")
		.replace(/\s+/g, " ")
		.trim();
	if (NO.test(said)) return "stop";
	return AFTER.test(said) ? "after" : "replace";
}
