import { graphemes } from "./composer-graphemes";
import { composerViewport } from "./composer-viewport";

/** Editor state: the composer's text plus the cursor's grapheme offset into it. */
export interface EditorState {
	value: string;
	cursorOffset: number;
	/** Display column retained through consecutive vertical movements. */
	preferredColumn?: number;
}

/**
 * Minimal mirror of ink's `Key` shape — only the fields the reducer reads.
 * Deliberately structural (not imported from "ink") so this file stays
 * ink-independent; ink's `Key` is a superset and satisfies this type as-is.
 */
export interface ComposerKey {
	leftArrow: boolean;
	rightArrow: boolean;
	backspace: boolean;
	delete: boolean;
	return: boolean;
	home: boolean;
	end: boolean;
	ctrl: boolean;
	meta: boolean;
	upArrow: boolean;
	downArrow: boolean;
	tab: boolean;
	shift: boolean;
}

export interface ApplyKeyResult {
	state: EditorState;
	/** The value to submit, when the edit triggers submission. */
	submit?: string;
}

/** Clamp a grapheme offset into `[0, length]`. */
export function clampOffset(offset: number, length: number): number {
	if (offset < 0) return 0;
	if (offset > length) return length;
	return offset;
}

/** Join a slice of graphemes back into a string. */
export function join(chars: string[]): string {
	return chars.join("");
}

// Whitespace is the only word boundary. Punctuation inside a token (e.g.
// "foo.bar") does not split it.

/**
 * Grapheme offset of the start of the "word" ending at (or before)
 * `cursorOffset` — i.e. where Option+Backspace / Ctrl-W would stop.
 */
export function wordBoundaryBefore(
	value: string,
	cursorOffset: number,
): number {
	const chars = graphemes(value);
	let i = clampOffset(cursorOffset, chars.length);
	// Skip contiguous whitespace immediately before the cursor.
	while (i > 0 && /\s/.test(chars[i - 1] as string)) i--;
	// Skip the contiguous run of non-whitespace before that.
	while (i > 0 && !/\s/.test(chars[i - 1] as string)) i--;
	return i;
}

/**
 * Grapheme offset of the end of the "word" starting at (or after)
 * `cursorOffset` — i.e. where Option+Delete / Option+Right would stop.
 */
export function wordBoundaryAfter(value: string, cursorOffset: number): number {
	const chars = graphemes(value);
	const length = chars.length;
	let i = clampOffset(cursorOffset, length);
	// Skip contiguous whitespace immediately after the cursor.
	while (i < length && /\s/.test(chars[i] as string)) i++;
	// Skip the contiguous run of non-whitespace after that.
	while (i < length && !/\s/.test(chars[i] as string)) i++;
	return i;
}

/** Move between display rows, or return undefined for a single-row draft. */
export function moveCursorVertically(
	state: EditorState,
	cursorOffset: number,
	columns: number,
	direction: -1 | 1,
): EditorState | undefined {
	const layout = composerViewport(state.value, cursorOffset, columns, 1);
	if (layout.totalRows <= 1) return undefined;

	const current = layout.positions.find(
		(position) => position.offset === cursorOffset,
	)!;
	const preferredColumn = state.preferredColumn ?? current.column;
	let row = current.row + direction;
	let target = cursorOffset;
	while (row >= 0 && row < layout.totalRows) {
		const candidates = layout.positions.filter(
			(position) => position.row === row,
		);
		if (candidates.length > 0) {
			// Floor to a visible grapheme boundary when the desired display
			// column lies within a wide glyph or expanded tab.
			const before = candidates.filter(
				(position) => position.column <= preferredColumn,
			);
			target = (before.at(-1) ?? candidates[0])!.offset;
			break;
		}
		// An expanded tab may occupy a row with no editable boundary.
		row += direction;
	}
	return { value: state.value, cursorOffset: target, preferredColumn };
}
