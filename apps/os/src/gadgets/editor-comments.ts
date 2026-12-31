import { germanCopy } from "@/shared/os-copy-de";
import type {
	OsOutputCommentThread,
	SlidePlace,
	TextPassage,
} from "@tedix/api-contract/schemas/os-output-comments";
import { editorIcon } from "./editor-icons";

export type CommentedCells = Extract<
	OsOutputCommentThread["anchor"],
	{ kind: "cells" }
>["cells"];

export interface EditorCommentThread {
	id: string;
	resolved: boolean;
	/** False once what it is about was deleted. */
	present: boolean;
	/** The saved revision its place was read from. */
	revision: number;
	passage?: TextPassage;
	cells?: CommentedCells;
	slide?: SlidePlace;
}

/** What Tedix, which holds the comments, tells an editor about them. */
export interface EditorCommentsState {
	canComment: boolean;
	/** Who this person is on a change they suggest, when they may suggest one. */
	you?: { by: string; name: string };
	threads: EditorCommentThread[];
	/** The thread the person is looking at. */
	active: string | null;
	/** Changes when the editor should bring the active place into view. */
	reveal: number;
	/** The person is writing a first comment on the place they chose. */
	writing: boolean;
	open: boolean;
	/** Changes when the person asks to comment from beside the file. */
	start: number;
}

/** What a new comment is about, and how its place reads beside the file. */
export type NewComment =
	| { passage: TextPassage }
	| {
			cells: { sheet: string; range: string; revision: number };
			label: string;
			text: string;
	  }
	| {
			slide: { slideId: string; elementId?: string };
			label: string;
			text: string;
	  };

export const EDITOR_COMMENTS_CSS = `
.editor-comments-count:empty{display:none}.editor-comments-count{font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}`;

/**
 * The part of comments every editor shares: what Tedix says about them, what
 * the editor asks for, and the toolbar button. Where a comment sits in the
 * file, and how it is marked, is up to the editor.
 */
export function createEditorComments({
	call: callHost,
	className,
	say,
	reason,
	receive,
	start,
}: {
	call: <T>(method: string, args: unknown) => Promise<T>;
	className: string;
	say: (text: string, error?: boolean) => void;
	reason: (error: unknown, fallback: string) => string;
	receive: (state: EditorCommentsState, first: boolean) => void;
	start: () => void;
}) {
	let state: EditorCommentsState | undefined;
	let reported: string | undefined;
	const call = (action: string, args: Record<string, unknown> = {}) =>
		callHost("doc.comments", { action, ...args });
	const send = (action: string, args?: Record<string, unknown>) =>
		void call(action, args).catch((error) =>
			say(reason(error, "Comments could not be opened."), true),
		);

	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = className;
	toggle.title = germanCopy("Comments", "Kommentare");
	toggle.innerHTML = editorIcon("comment");
	const count = document.createElement("span");
	count.className = "editor-comments-count";
	toggle.append(count);
	toggle.onmousedown = (event) => event.preventDefault();
	toggle.onclick = () => send("toggle");

	const message = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/comments" ||
			!Array.isArray(event.data.params?.threads)
		)
			return;
		const before = state;
		state = event.data.params as EditorCommentsState;
		const open = state.threads.filter(({ resolved }) => !resolved).length;
		count.textContent = open ? String(open) : "";
		toggle.setAttribute(
			"aria-label",
			open
				? germanCopy(`Comments, ${open} open`, `Kommentare, ${open} offen`)
				: toggle.title,
		);
		toggle.setAttribute("aria-pressed", String(state.open));
		receive(state, !before);
		if (before && before.start !== state.start) start();
	};
	window.addEventListener("message", message);

	return {
		toggle,
		get state() {
			return state;
		},
		/** Resolved ones are only marked while the person looks at them. */
		shown: () =>
			state?.threads.filter(
				({ id, resolved }) => !resolved || id === state!.active,
			) ?? [],
		// A page that shows the file without comments, such as a public link, does
		// not know this call; the editor then has no comment controls.
		ready: () => void call("ready").catch(() => undefined),
		focus: (threadId: string) => send("focus", { threadId }),
		begin: (about: NewComment) => send("new", about),
		/** The place of a thread is older than the file: ask to read it again. */
		stale: () => void call("stale").catch(() => undefined),
		/** Tells Tedix where the comments are now, in order; one left out is gone. */
		report(places: { id: string; label?: string; text?: string }[]) {
			if (!state?.threads.length) return;
			const next = JSON.stringify(places);
			if (next === reported) return;
			reported = next;
			void call("placed", { places }).catch(() => undefined);
		},
		stop() {
			window.removeEventListener("message", message);
			toggle.remove();
		},
	};
}
