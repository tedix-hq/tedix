import { undo } from "@codemirror/commands";
import { EditorView } from "@codemirror/view";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { describe, expect, it } from "vite-plus/test";
import {
	applyCodeChange,
	type CodeChange,
	type CodeContent,
} from "@/collab/ot/code-change";
import type { OtEditSession } from "@/collab/ot/edit-session";
import { CanvasCodeEditor, type CanvasCodeEditorProps } from "./canvas-editor";

const PATH = "content";

/**
 * A hand-written `OtEditSession`: stable identity (the editor's rebuild key), a local text buffer,
 * and recorders for what the editor pushed. No OT client, no socket — the seam is the whole point.
 */
class FakeSession implements OtEditSession {
	readonly localChanges: { change: CodeChange; newText: string }[] = [];
	block: ReturnType<OtEditSession["blocked"]> = null;
	#text: string;
	#listeners = new Set<(change: CodeChange) => void>();

	constructor(text: string) {
		this.#text = text;
	}

	text(): string {
		return this.#text;
	}

	applyLocal(change: CodeChange, _path: string, newText: string): void {
		this.localChanges.push({ change, newText });
		this.#text = newText;
	}

	onRemote(listener: (change: CodeChange) => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	blocked() {
		return this.block;
	}

	/** Deliver a change as though it came from another replica. */
	emit(change: CodeChange): void {
		for (const listener of this.#listeners) listener(change);
	}
}

function render(props: CanvasCodeEditorProps) {
	(
		globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
	).IS_REACT_ACT_ENVIRONMENT = true;
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root: Root = createRoot(container);
	act(() => {
		root.render(createElement(CanvasCodeEditor, props));
	});
	const host = container.querySelector<HTMLElement>(
		'[data-testid="canvas-editor"]',
	);
	if (host === null) throw new Error("editor host did not render");
	const view = EditorView.findFromDOM(host);
	if (view === null) throw new Error("CodeMirror view did not mount");
	return {
		view,
		unmount: () => {
			act(() => root.unmount());
			container.remove();
		},
	};
}

/** Type at the end of the document, the way a keystroke would. */
function typeAtEnd(view: EditorView, insert: string) {
	act(() => {
		view.dispatch({
			changes: { from: view.state.doc.length, insert },
		});
	});
}

describe("CanvasCodeEditor", () => {
	it("replays a local newline at the correct offset after CRLF", () => {
		const before = "a\r\nb";
		const session = new FakeSession(before);
		const rendered = render({ session, path: PATH });
		typeAtEnd(rendered.view, "\n");

		expect(session.localChanges).toHaveLength(1);
		const pushed = session.localChanges[0]!;
		expect(pushed.newText).toBe("a\r\nb\n");
		expect(pushed.newText).toBe(rendered.view.state.doc.toString());

		// Replay against the stored text: dropping the carriage return shifts the edit.
		const content: CodeContent = new Map([[PATH, before]]);
		expect(applyCodeChange(content, pushed.change).get(PATH)).toBe(
			pushed.newText,
		);
		rendered.unmount();
	});

	it("applies a remote edit without echoing it or undoing it with the local edit", () => {
		const session = new FakeSession("ab");
		const rendered = render({ session, path: PATH });
		typeAtEnd(rendered.view, "c");
		expect(session.localChanges).toHaveLength(1);
		act(() => {
			session.emit([[PATH, { edit: [1, [0, "X"], 2] }]]);
		});
		expect(rendered.view.state.doc.toString()).toBe("aXbc");
		expect(session.localChanges).toHaveLength(1);

		// One undo removes this user's own "c" and nothing else — the collaborator's "X" survives.
		act(() => {
			undo(rendered.view);
		});
		expect(rendered.view.state.doc.toString()).toBe("aXb");
		rendered.unmount();
	});

	it("ignores a remote change addressed to another file", () => {
		const session = new FakeSession("ab");
		const rendered = render({ session, path: PATH });
		act(() => {
			session.emit([["other", { set: "nope" }]]);
		});
		expect(rendered.view.state.doc.toString()).toBe("ab");
		rendered.unmount();
	});

	it("throws rather than clipping when a remote edit disagrees with the document", () => {
		const session = new FakeSession("ab");
		const rendered = render({ session, path: PATH });
		// An edit built against a 20-unit text. Position-based specs make this a visible failure;
		// ChangeSet.fromJSON would have clipped it into a silently divergent replica.
		expect(() => {
			session.emit([[PATH, { edit: [10, [5, "boom"], 5] }]]);
		}).toThrow();
		rendered.unmount();
	});
});
