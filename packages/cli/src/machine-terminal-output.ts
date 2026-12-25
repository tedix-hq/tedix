/** Raw terminal bytes as readable text, cut where the next read can go on. */

/** Kept under the stored limit of a result, with room for its header. */
export const TERMINAL_OUTPUT_MAX_BYTES = 16_000;

/** A sequence the terminal has only half sent, at the end of the bytes. */
const OPEN_ESCAPE =
	/\x1b(?:[()#%]|\[[0-?]{0,40}[ -/]{0,4}|[\]PX^_][^\x07\x1b]{0,400}\x1b?)?$/;

/** Bytes at the end that belong to a character still being sent. */
function openCharacter(bytes: Buffer): number {
	for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
		const byte = bytes[bytes.length - back]!;
		if ((byte & 0xc0) === 0x80) continue;
		const needs = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
		return needs > back ? back : 0;
	}
	return 0;
}

/**
 * How many of these bytes to answer with now. The rest, half a character, half
 * a control sequence or what does not fit, is left for the next read, so
 * nothing is lost or garbled between two reads.
 */
export function terminalOutputCut(bytes: Buffer, ended: boolean): number {
	const full = bytes.length > TERMINAL_OUTPUT_MAX_BYTES;
	if (!full && ended) return bytes.length;
	let part = bytes.subarray(0, TERMINAL_OUTPUT_MAX_BYTES);
	if (full) {
		// Whole lines, unless one line fills most of the answer.
		const line = part.lastIndexOf(0x0a) + 1;
		if (line > TERMINAL_OUTPUT_MAX_BYTES / 2) return line;
	}
	part = part.subarray(0, part.length - openCharacter(part));
	const open = OPEN_ESCAPE.exec(part.subarray(-500).toString("latin1"));
	const cut = open ? part.length - open[0].length : part.length;
	// Never answer a full read with nothing: that read would repeat for ever.
	return cut === 0 && full ? part.length : cut;
}

/** Text without colors, cursor moves and other control sequences. */
export function terminalText(bytes: Buffer): string {
	return bytes
		.toString("utf8")
		.replace(/\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[ -/]*[0-~]/g, "")
		.replace(/\r+\n/g, "\n")
		.replace(/\r/g, "\n")
		.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}
