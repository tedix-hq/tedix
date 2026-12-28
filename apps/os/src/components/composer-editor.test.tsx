import { EditorSelection, EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { composerEditorExtensions } from "./composer-editor";
import { enterStaysInEditor, indent, newLine } from "./composer-markdown-keys";

const views: EditorView[] = [];
afterEach(() => {
	for (const view of views.splice(0)) view.destroy();
});

/** An editor holding `doc`, the caret at `|` (or at the end). */
function editor(doc: string) {
	const at = doc.indexOf("|");
	const text = doc.replace("|", "");
	const view = new EditorView({
		parent: document.body,
		state: EditorState.create({
			doc: text,
			selection: EditorSelection.cursor(at < 0 ? text.length : at),
			extensions: composerEditorExtensions(),
		}),
	});
	views.push(view);
	return view;
}
const type = (view: EditorView, text: string) =>
	view.dispatch(view.state.replaceSelection(text));

describe("composer editor", () => {
	it("holds a list and a code block as the Markdown that was typed", () => {
		const view = editor("");
		type(view, "- one");
		newLine(view);
		type(view, "two");
		newLine(view);
		newLine(view);
		type(view, "```ts");
		expect(enterStaysInEditor(view.state)).toBe(true);
		newLine(view);
		type(view, "const **a** = 1;");
		expect(enterStaysInEditor(view.state)).toBe(true);
		expect(view.state.doc.toString()).toBe(
			"- one\n- two\n```ts\nconst **a** = 1;\n```",
		);
	});

	it("leaves a code block on a typed closing fence or two blank lines", () => {
		const typed = editor("```\ncode\n```|\n```");
		newLine(typed);
		expect(typed.state.doc.toString()).toBe("```\ncode\n```\n");
		expect(enterStaysInEditor(typed.state)).toBe(false);

		const blank = editor("```\ncode\n\n|\n```");
		newLine(blank);
		expect(blank.state.doc.toString()).toBe("```\ncode\n```\n");
	});

	it("leaves a quote on an empty line and keeps code quoted inside one", () => {
		const view = editor("> said");
		newLine(view);
		newLine(view);
		type(view, "after");
		expect(view.state.doc.toString()).toBe("> said\nafter");

		const code = editor("> ```\n> a|\n> ```");
		newLine(code);
		type(code, "b");
		expect(code.state.doc.toString()).toBe("> ```\n> a\n> b\n> ```");
	});

	it("nests and numbers a list item with Tab, and leaves prose alone", () => {
		const view = editor("1. one\n2. two");
		expect(indent("in")(view)).toBe(true);
		expect(view.state.doc.toString()).toBe("1. one\n   1. two");
		indent("out")(view);
		expect(view.state.doc.toString()).toBe("1. one\n2. two");
		expect(indent("in")(editor("plain words"))).toBe(false);
	});

	it("never changes the text by drawing it", () => {
		const doc = "# Title\n\n> **bold** and `code`\n\n- [ ] task\n\n---\n";
		const view = editor(doc);
		expect(view.state.doc.toString()).toBe(doc);
		expect(view.contentDOM.querySelector(".cm-md-strong")).not.toBeNull();
	});
});
