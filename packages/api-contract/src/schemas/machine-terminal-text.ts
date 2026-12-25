/**
 * What may be typed into an open terminal. A command must be seen whole when
 * it is checked and approved, so typed text is always complete lines: nothing
 * may join, recall or complete a line that was not in the call itself.
 */

/** The terminal's own line buffer holds 1,024 bytes; a longer line is cut. */
const LINE_MAX_BYTES = 1_000;

/** Why this text cannot be typed, or undefined when it can. */
export function machineTerminalTextProblem(text: string): string | undefined {
	if (/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/.test(text))
		return "Type plain text only: no Tab, arrow or other control characters. Ctrl-C and Ctrl-D go in key";
	const encoder = new TextEncoder();
	for (const line of text.split("\n")) {
		if (encoder.encode(line).length > LINE_MAX_BYTES)
			return `Keep each line under ${LINE_MAX_BYTES} bytes; put longer text in a file with write_file`;
		if (line.endsWith("\\"))
			return "A line cannot end in a backslash, because it would join the next one";
		if (/^\^/.test(line) || /(?:^|[\s;&|("])!(?![\s=~(]|$)/.test(line))
			return "Write the command out in full instead of using a history shortcut such as !! or ^old^new";
	}
	return undefined;
}
