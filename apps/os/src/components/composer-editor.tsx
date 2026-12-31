/**
 * The message box with live Markdown. Its document is the message exactly as it
 * will be sent; only its drawing is formatted. To the composer it is a text
 * field: its content element has `value`, a selection and `disabled`, like the
 * plain textarea it replaces.
 *
 * Loaded when a chat opens (see `composer-input.tsx`).
 */

import "./composer-editor.css";
import { history, historyKeymap, standardKeymap } from "@codemirror/commands";
import {
	deleteMarkupBackward,
	markdownLanguage,
	pasteURLAsLink,
} from "@codemirror/lang-markdown";
import { indentUnit, LanguageSupport } from "@codemirror/language";
import {
	Annotation,
	Compartment,
	EditorState,
	Prec,
	Transaction,
} from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { useLayoutEffect, useRef } from "react";
import {
	enterStaysInEditor,
	indent,
	newLine,
	wrapSelection,
} from "./composer-markdown-keys";
import { markdownPreview } from "./composer-markdown-preview";
import type { ComposerField } from "./composer-input-controls";

/** The draft changed outside the editor: recall, dictation, another chat. */
const external = Annotation.define<boolean>();

export type ComposerEditorProps = {
	value: string;
	fieldRef: (field: ComposerField | null) => void;
	/** Where the plain field had the caret when this editor took over. */
	takeover: { from: number; to: number } | null;
	attributes: Record<string, string>;
	disabled: boolean;
	readOnly: boolean;
	hidden: boolean;
	onChange: (field: ComposerField) => void;
	onSelect: (field: ComposerField) => void;
	onBlur: (next: EventTarget | null) => void;
	onKeyDown: (event: KeyboardEvent, field: ComposerField) => void;
	onFiles: (files: File[]) => void;
	pastedFiles: (clipboard: DataTransfer) => File[];
	/** Whether the message box writes this paste itself. */
	takesPaste: (clipboard: DataTransfer) => boolean;
	onScroll: (scrollTop: number) => void;
};

export function composerEditorExtensions() {
	return [
		// Not markdown(): it also loads the HTML, CSS and JavaScript grammars,
		// which a message box does not need.
		new LanguageSupport(markdownLanguage, pasteURLAsLink),
		indentUnit.of("  "),
		history(),
		keymap.of([
			{ key: "Enter", run: newLine, shift: newLine },
			{ key: "Tab", run: indent("in"), shift: indent("out") },
			{ key: "Backspace", run: deleteMarkupBackward },
			...historyKeymap,
			...standardKeymap,
		]),
		EditorView.inputHandler.of((view, _from, _to, text) =>
			wrapSelection(view, text),
		),
		EditorView.lineWrapping,
		markdownPreview,
	];
}

export function ComposerEditor(props: ComposerEditorProps) {
	const host = useRef<HTMLDivElement>(null);
	const viewRef = useRef<EditorView | null>(null);
	const configuration = useRef(new Compartment());
	const latest = useRef(props);
	latest.current = props;

	const configured = () => {
		const { attributes, disabled, readOnly, value } = latest.current;
		return [
			EditorView.editable.of(!disabled),
			EditorState.readOnly.of(disabled || readOnly),
			EditorView.contentAttributes.of({
				// Phone keyboards correct and capitalise as they do in a textarea.
				spellcheck: "true",
				autocorrect: "on",
				autocapitalize: "sentences",
				"aria-multiline": "true",
				...attributes,
				...(value ? {} : { "data-empty": "" }),
			}),
		];
	};

	useLayoutEffect(() => {
		const { value, takeover } = latest.current;
		const view: EditorView = new EditorView({
			parent: host.current!,
			state: EditorState.create({
				doc: value,
				selection: {
					anchor: Math.min(takeover?.from ?? value.length, value.length),
					head: Math.min(takeover?.to ?? value.length, value.length),
				},
				extensions: [
					Prec.highest(
						EditorView.domEventHandlers({
							keydown(event) {
								latest.current.onKeyDown(event, field);
								return event.defaultPrevented;
							},
							paste(event) {
								const files = event.clipboardData
									? latest.current.pastedFiles(event.clipboardData)
									: [];
								if (!files.length) {
									const taken =
										event.clipboardData !== null &&
										latest.current.takesPaste(event.clipboardData);
									if (taken) event.preventDefault();
									return taken;
								}
								event.preventDefault();
								latest.current.onFiles(files);
								return true;
							},
							// The chat takes dropped files; their text stays out.
							drop: (event) => Boolean(event.dataTransfer?.files.length),
							blur(event) {
								latest.current.onBlur(event.relatedTarget);
							},
						}),
					),
					composerEditorExtensions(),
					configuration.current.of(configured()),
					EditorView.updateListener.of((update) => {
						if (update.transactions.some((tr) => tr.annotation(external)))
							return;
						if (update.docChanged) latest.current.onChange(field);
						else if (update.selectionSet) latest.current.onSelect(field);
					}),
				],
			}),
		});
		viewRef.current = view;
		const field = view.contentDOM as unknown as ComposerField;
		let focusing = false;
		Object.defineProperties(field, {
			value: { get: () => view.state.doc.toString() },
			selectionStart: { get: () => view.state.selection.main.from },
			selectionEnd: { get: () => view.state.selection.main.to },
			disabled: { get: () => latest.current.disabled },
			hidden: { get: () => latest.current.hidden },
			setSelectionRange: {
				value: (from: number, to: number) => {
					const { length } = view.state.doc;
					view.dispatch({
						selection: {
							anchor: Math.min(from, length),
							head: Math.min(to, length),
						},
						scrollIntoView: true,
					});
				},
			},
			focus: {
				value: (options?: FocusOptions) => {
					HTMLElement.prototype.focus.call(view.contentDOM, options);
					// `view.focus` focuses this element again on its way.
					if (focusing) return;
					focusing = true;
					view.focus();
					focusing = false;
				},
			},
			enterStaysInEditor: { value: () => enterStaysInEditor(view.state) },
			caretRect: {
				value: (offset: number) => {
					const at = view.coordsAtPos(Math.min(offset, view.state.doc.length));
					return at
						? new DOMRect(at.left, at.top, 0, at.bottom - at.top)
						: view.contentDOM.getBoundingClientRect();
				},
			},
		});
		const scrolled = () => latest.current.onScroll(view.scrollDOM.scrollTop);
		view.scrollDOM.addEventListener("scroll", scrolled);
		latest.current.fieldRef(field);
		if (takeover) field.focus({ preventScroll: true });
		return () => {
			view.scrollDOM.removeEventListener("scroll", scrolled);
			latest.current.fieldRef(null);
			view.destroy();
			viewRef.current = null;
		};
	}, []);

	useLayoutEffect(() => {
		const view = viewRef.current!;
		const current = view.state.doc.toString();
		if (current === props.value) return;
		view.dispatch({
			changes: { from: 0, to: current.length, insert: props.value },
			selection: { anchor: view.state.toText(props.value).length },
			annotations: [external.of(true), Transaction.addToHistory.of(false)],
			scrollIntoView: true,
		});
	}, [props.value]);

	useLayoutEffect(() => {
		viewRef.current!.dispatch({
			effects: configuration.current.reconfigure(configured()),
		});
	}, [
		JSON.stringify(props.attributes),
		props.disabled,
		props.readOnly,
		!props.value,
	]);

	return (
		<div
			className="composer-editor workspace-chat-composer-input type-tedix-body"
			hidden={props.hidden}
			ref={host}
		/>
	);
}
