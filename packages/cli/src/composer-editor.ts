/**
 * Pure, ink-independent composer editing logic for the tedix CLI's REPL
 * input line. Kept free of ink/React imports.
 *
 * This module owns EVERYTHING that happens to a single keystroke once it
 * reaches the composer's own text field: character insertion, cursor
 * movement, word-level jump/delete, line-kill (Ctrl-K/Ctrl-U), and submit.
 * Keys that belong to the OUTER ink-repl-keyboard.ts useInput hook (slash-menu nav,
 * history recall, Ctrl-C/Ctrl-D/Ctrl-L) are explicit no-ops here so both
 * hooks agree on ownership without either one needing to call
 * stopPropagation (ink's input emitter has no such concept — every useInput
 * hook fires on every keystroke and self-guards).
 */

import {
	clampOffset,
	join,
	moveCursorVertically,
	wordBoundaryAfter,
	wordBoundaryBefore,
	type ApplyKeyResult,
	type ComposerKey,
	type EditorState,
} from "./composer-cursor";
import { graphemes } from "./composer-graphemes";

export { wordBoundaryAfter, wordBoundaryBefore } from "./composer-cursor";
export type {
	ApplyKeyResult,
	ComposerKey,
	EditorState,
} from "./composer-cursor";

/**
 * Apply one ink `useInput` keystroke to composer state. Pure: no side
 * effects, never throws, always returns a valid `{ value, cursorOffset }`.
 */
export function applyComposerKey(
	state: EditorState,
	input: string,
	key: ComposerKey,
	columns = Number.MAX_SAFE_INTEGER,
): ApplyKeyResult {
	const chars = graphemes(state.value);
	const length = chars.length;
	const cursorOffset = clampOffset(state.cursorOffset, length);

	if (key.upArrow || key.downArrow) {
		const nextState = moveCursorVertically(
			state,
			cursorOffset,
			columns,
			key.upArrow ? -1 : 1,
		);
		if (nextState) return { state: nextState };
	}

	// Keys owned by the OUTER ink-repl-keyboard.ts useInput hook (slash-menu nav,
	// history recall, Ctrl-C, Ctrl-D quit, Ctrl-L clear-screen) — no-op here so
	// neither hook double-handles nor a stray letter leaks into the text.
	if (
		key.upArrow ||
		key.downArrow ||
		key.tab ||
		(key.shift && key.tab) ||
		(key.ctrl && input === "c") ||
		(key.ctrl && input === "d") ||
		(key.ctrl && input === "l")
	) {
		return { state: { value: state.value, cursorOffset } };
	}

	// Modified Enter is an explicit newline; plain Enter keeps submit semantics.
	if (
		(key.return || input === "\r" || input === "\n") &&
		(key.shift || key.meta)
	) {
		return {
			state: insertComposerText({ value: state.value, cursorOffset }, "\n"),
		};
	}

	// Some PTYs deliver an editing control plus following text as a single
	// unclassified chunk (for example Ctrl-U followed by a paste). Ink does not
	// set `key.ctrl` in that shape, so replay the two kill controls here instead
	// of inserting their C0 bytes into the composer. A final Enter retains the
	// normal coalesced text+submit contract below.
	if (
		!key.ctrl &&
		!key.meta &&
		(input.includes("\u0015") || input.includes("\u000b"))
	) {
		const trailingTerminator = input.endsWith("\r") || input.endsWith("\n");
		const content = trailingTerminator ? input.slice(0, -1) : input;
		let nextValue = state.value;
		let nextCursorOffset = cursorOffset;
		for (const char of content) {
			const current = graphemes(nextValue);
			if (char === "\u0015") {
				nextValue = join(current.slice(nextCursorOffset));
				nextCursorOffset = 0;
			} else if (char === "\u000b") {
				nextValue = join(current.slice(0, nextCursorOffset));
			} else {
				const inserted = insertComposerText(
					{ value: nextValue, cursorOffset: nextCursorOffset },
					char,
				);
				nextValue = inserted.value;
				nextCursorOffset = inserted.cursorOffset;
			}
		}
		const nextState = { value: nextValue, cursorOffset: nextCursorOffset };
		return trailingTerminator
			? { state: nextState, submit: nextValue }
			: { state: nextState };
	}

	// Ink keeps CR/LF attached to a preceding plain-text run when both arrive in
	// one stdin chunk. Real PTYs, automation, SSH, and tmux can coalesce exactly
	// that text+Enter pair (live repro: "/sessions\r" rendered a literal CR and
	// waited for another Enter). Treat ONE trailing terminator as submit while
	// preserving the printable prefix as the final edit. Embedded/multiple
	// newlines remain paste content and are not executed as multiple commands.
	const trailingTerminator = input.endsWith("\r") || input.endsWith("\n");
	const inputBeforeTerminator = trailingTerminator ? input.slice(0, -1) : input;
	if (
		trailingTerminator &&
		!inputBeforeTerminator.includes("\r") &&
		!inputBeforeTerminator.includes("\n")
	) {
		const inserted = graphemes(inputBeforeTerminator);
		const nextValue = join([
			...chars.slice(0, cursorOffset),
			...inserted,
			...chars.slice(cursorOffset),
		]);
		const nextState = {
			value: nextValue,
			cursorOffset: graphemes(
				join(chars.slice(0, cursorOffset)) + inputBeforeTerminator,
			).length,
		};
		return { state: nextState, submit: nextValue };
	}

	if (key.return) {
		return { state: { value: state.value, cursorOffset }, submit: state.value };
	}

	// Ctrl-J (raw LF, 0x0A) is a parser quirk in ink's non-kitty legacy path:
	// parseKeypress special-cases '\n' as name:"enter" WITHOUT setting
	// key.ctrl, and use-input.js only clears `input` / sets `key.return` for
	// name:"return" (Ctrl-M / plain Enter) — so a bare Ctrl-J arrives here as
	// `key = {ctrl:false, meta:false, ...}` with `input === "\n"`, which would
	// otherwise fall through the ctrl/meta guard below and splice a raw
	// newline into the single-line buffer. Treat it as submit (the behavior
	// ink's own "enter" naming implies, and the classic canonical-terminal
	// meaning of LF) rather than corrupting the value or silently eating it.
	// ── Word jump: Option+Left/Right, or the ESC+letter emacs form (b/f). ────
	if (
		(key.meta && (key.leftArrow || input === "b")) ||
		(key.ctrl && key.leftArrow)
	) {
		return {
			state: {
				value: state.value,
				cursorOffset: wordBoundaryBefore(state.value, cursorOffset),
			},
		};
	}
	if (
		(key.meta && (key.rightArrow || input === "f")) ||
		(key.ctrl && key.rightArrow)
	) {
		return {
			state: {
				value: state.value,
				cursorOffset: wordBoundaryAfter(state.value, cursorOffset),
			},
		};
	}

	// ── Word delete: Option+Backspace/Delete, and Ctrl-W (unix-word-rubout). ─
	if ((key.meta && key.backspace) || (key.ctrl && input === "w")) {
		const start = wordBoundaryBefore(state.value, cursorOffset);
		const nextValue = join([
			...chars.slice(0, start),
			...chars.slice(cursorOffset),
		]);
		return { state: { value: nextValue, cursorOffset: start } };
	}
	if (key.meta && key.delete) {
		const end = wordBoundaryAfter(state.value, cursorOffset);
		const nextValue = join([
			...chars.slice(0, cursorOffset),
			...chars.slice(end),
		]);
		return { state: { value: nextValue, cursorOffset } };
	}

	// ── Home/End, incl. Ctrl-A / Ctrl-E (readline convention). ──────────────
	if (key.home || (key.ctrl && input === "a")) {
		return { state: { value: state.value, cursorOffset: 0 } };
	}
	if (key.end || (key.ctrl && input === "e")) {
		return { state: { value: state.value, cursorOffset: length } };
	}

	// ── Kill-to-end / kill-to-start (Ctrl-K / Ctrl-U). ───────────────────────
	if (key.ctrl && input === "k") {
		const nextValue = join(chars.slice(0, cursorOffset));
		return { state: { value: nextValue, cursorOffset } };
	}
	if (key.ctrl && input === "u") {
		const nextValue = join(chars.slice(cursorOffset));
		return { state: { value: nextValue, cursorOffset: 0 } };
	}

	// ── Plain arrow movement (no meta). ──────────────────────────────────────
	if (key.leftArrow) {
		return {
			state: {
				value: state.value,
				cursorOffset: clampOffset(cursorOffset - 1, length),
			},
		};
	}
	if (key.rightArrow) {
		return {
			state: {
				value: state.value,
				cursorOffset: clampOffset(cursorOffset + 1, length),
			},
		};
	}

	// ── Plain single-char delete (no meta), grapheme-aware. ────────────────
	if (key.backspace) {
		if (cursorOffset === 0)
			return { state: { value: state.value, cursorOffset } };
		const nextValue = join([
			...chars.slice(0, cursorOffset - 1),
			...chars.slice(cursorOffset),
		]);
		return { state: { value: nextValue, cursorOffset: cursorOffset - 1 } };
	}
	if (key.delete) {
		if (cursorOffset >= length)
			return { state: { value: state.value, cursorOffset } };
		const nextValue = join([
			...chars.slice(0, cursorOffset),
			...chars.slice(cursorOffset + 1),
		]);
		return { state: { value: nextValue, cursorOffset } };
	}

	// ── Any other ctrl/meta chord not explicitly bound above → safely ignore.
	// This is the core fix: an unbound control chord must never fall through
	// to the plain-insert branch and echo its letter into the text.
	if (key.ctrl || key.meta) {
		return { state: { value: state.value, cursorOffset } };
	}

	// Plain input, including legacy multiline paste. Bracketed paste uses the
	// separate insertComposerText entry point and never passes submit detection.
	if (input.length > 0) {
		return {
			state: insertComposerText({ value: state.value, cursorOffset }, input),
		};
	}

	// No recognized key and no input text (e.g. a bare modifier or an escape
	// sequence ink didn't resolve to any of the above) → no-op.
	return { state: { value: state.value, cursorOffset } };
}

/** Insert text without interpreting controls or a trailing newline as submit. */
export function insertComposerText(
	state: EditorState,
	input: string,
): EditorState {
	const chars = graphemes(state.value);
	const cursor = clampOffset(state.cursorOffset, chars.length);
	const prefix = join(chars.slice(0, cursor)) + input.replace(/\r\n?/g, "\n");
	const value = prefix + join(chars.slice(cursor));
	return {
		value,
		cursorOffset: Math.min(graphemes(prefix).length, graphemes(value).length),
	};
}
