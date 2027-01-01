import {
	DOCUMENT_COLOR_OPTIONS,
	documentColorCss,
} from "@tedix/api-contract/utils/os-document-colors";
import { germanCopy } from "@/shared/os-copy-de";
import { applyDocumentStyle, type Editor } from "./doc-engine";
import { editorIcon, type EditorIcon } from "./editor-icons";
import type { createDocExport } from "./doc-export";
import { insertPageBreak } from "./doc-insert";
import { PHONE_WIDTH } from "./doc-layout";
import type { DocPopovers } from "./doc-popovers";
import { clearFormatting, textSizeField } from "./doc-text-style";

const PALETTE = [{ label: "Default", name: "" }, ...DOCUMENT_COLOR_OPTIONS];

export type DocToolbarCommandsContext = {
	editor: Editor | undefined;
	run: () => ReturnType<Editor["chain"]>;
	popovers: DocPopovers;
	focusEditorOnClose: (restoreFocus: boolean) => void;
	addList: (name: "bulletList" | "orderedList" | "taskList") => unknown;
	toolbar: HTMLElement;
	menu: HTMLElement;
	colors: HTMLElement;
	imageInput: HTMLInputElement;
	editable: boolean;
	visitor: boolean;
	mac: boolean;
	controls: () => void;
	buttons: {
		node: HTMLButtonElement;
		active?: () => boolean;
		can?: () => boolean;
	}[];
	openLink: (owner: HTMLElement) => void;
	openInsert: (owner: HTMLElement) => void;
	openTablePicker: (anchor: HTMLElement) => void;
	openFind: (replace: boolean) => void;
	openReportFigures?: () => void;
	openTranslation?: () => void;
	docExport: ReturnType<typeof createDocExport>;
	toggleHeadings: (owner: HTMLElement) => void;
	taskDraft?: { canOpen: () => boolean; open: () => void };
	taskBatch?: { canOpen: () => boolean; open: () => void };
	openSourceTasks?: () => void;
};

/** "1240 words", or "35 of 1240 words" while text is selected. */
function wordCount(editor: Editor | undefined): string {
	if (!editor) return "";
	const { doc, selection } = editor.state;
	const count = (from: number, to: number) =>
		doc
			.textBetween(from, to, " ", " ")
			.split(/\s+/)
			.filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
	const all = count(0, doc.content.size);
	const english = `${all} ${all === 1 ? "word" : "words"}`;
	if (selection.empty)
		return germanCopy(english, `${all} ${all === 1 ? "Wort" : "Wörter"}`);
	const selected = count(selection.from, selection.to);
	return germanCopy(
		`${selected} of ${english}`,
		`${selected} von ${all} ${all === 1 ? "Wort" : "Wörtern"}`,
	);
}

export function buildDocToolbarCommands(
	context: DocToolbarCommandsContext,
	showShortcuts: () => void,
) {
	const {
		run,
		popovers: { showPop, closePop, isPopOpen },
		focusEditorOnClose,
		addList,
		toolbar,
		menu,
		colors,
		imageInput,
		editable,
		visitor,
		mac,
		controls,
		buttons,
		openLink,
		openInsert,
		openTablePicker,
		openFind,
		openReportFigures,
		openTranslation,
		docExport: { exportAs, exports },
		toggleHeadings,
		taskDraft,
		taskBatch,
		openSourceTasks,
	} = context;
	let blockStyle: HTMLSelectElement | undefined;
	let paintButton: HTMLButtonElement | undefined;
	let sizeField: ReturnType<typeof textSizeField> | undefined;
	const keys = (key: string, shift = false) =>
		mac
			? ` ⌘${shift ? "⇧" : ""}${key}`
			: ` Ctrl+${shift ? "Shift+" : ""}${key}`;
	function button(
		target: HTMLElement,
		label: string,
		icon: EditorIcon | undefined,
		action: () => unknown,
		active?: () => boolean,
		can?: () => boolean,
	) {
		const node = document.createElement("button");
		node.type = "button";
		if (icon) {
			node.innerHTML = editorIcon(icon);
			node.title = label;
			node.setAttribute("aria-label", label);
		} else node.textContent = label;
		node.onmousedown = (event) => event.preventDefault();
		node.onclick = () => {
			action();
			controls();
		};
		target.append(node);
		buttons.push({ node, active, can });
		return node;
	}
	const divider = () => {
		const line = document.createElement("span");
		line.className = "doc-sep";
		line.setAttribute("aria-hidden", "true");
		toolbar.append(line);
	};
	const group = (label: string) => {
		const section = document.createElement("div");
		section.className = "doc-menu-group";
		section.setAttribute("role", "group");
		section.setAttribute("aria-label", label);
		const heading = document.createElement("p");
		heading.setAttribute("aria-hidden", "true");
		heading.textContent = label;
		section.append(heading);
		menu.append(section);
		return section;
	};

	const addSection = () =>
		run()
			.insertContent({
				type: "details",
				content: [
					{
						type: "detailsSummary",
						content: [{ type: "text", text: "Details" }],
					},
					{ type: "detailsContent", content: [{ type: "paragraph" }] },
				],
			})
			.run();
	const addNote = () =>
		run()
			.insertContent({ type: "callout", content: [{ type: "paragraph" }] })
			.run();
	if (openSourceTasks || (editable && (taskDraft || taskBatch))) {
		const tasks = group(germanCopy("Tasks", "Aufgaben"));
		if (openSourceTasks)
			button(
				tasks,
				germanCopy("Document tasks", "Dokumentaufgaben"),
				undefined,
				openSourceTasks,
			);
		if (editable && taskDraft)
			button(
				tasks,
				germanCopy("Create task from to-do", "Aufgabe aus To-do erstellen"),
				undefined,
				taskDraft.open,
				undefined,
				taskDraft.canOpen,
			);
		if (editable && taskBatch)
			button(
				tasks,
				germanCopy(
					"Create tasks from table or list",
					"Aufgaben aus Tabelle oder Liste erstellen",
				),
				undefined,
				taskBatch.open,
				undefined,
				taskBatch.canOpen,
			);
	}
	if (editable) {
		const tools = group(germanCopy("Tools", "Werkzeuge"));
		button(
			tools,
			germanCopy("Find and replace", "Suchen und ersetzen") + keys("H", true),
			undefined,
			() => openFind(true),
		);
		if (openReportFigures)
			button(
				tools,
				germanCopy(
					"Check figures against a sheet",
					"Zahlen mit einer Tabelle abgleichen",
				),
				undefined,
				openReportFigures,
			);
		button(
			toolbar,
			germanCopy("Undo", "Rückgängig") + keys("Z"),
			"undo",
			() => run().undo().run(),
			undefined,
			() => context.editor!.can().undo(),
		);
		button(
			toolbar,
			germanCopy("Redo", "Wiederholen") + keys("Z", true),
			"redo",
			() => run().redo().run(),
			undefined,
			() => context.editor!.can().redo(),
		);
		divider();
		const styles = (blockStyle = document.createElement("select"));
		styles.setAttribute(
			"aria-label",
			germanCopy("Block style", "Absatzformat"),
		);
		for (const [value, text] of [
			["paragraph", "Text"],
			["title", germanCopy("Title", "Titel")],
			["1", germanCopy("Heading 1", "Überschrift 1")],
			["2", germanCopy("Heading 2", "Überschrift 2")],
			["3", germanCopy("Heading 3", "Überschrift 3")],
			["quote", germanCopy("Quote", "Zitat")],
			["code", germanCopy("Code block", "Codeblock")],
		]) {
			const option = document.createElement("option");
			option.value = value!;
			option.textContent = text!;
			styles.append(option);
		}
		styles.onchange = () => {
			if (context.editor)
				applyDocumentStyle(
					context.editor,
					styles.value as Parameters<typeof applyDocumentStyle>[1],
				);
		};
		sizeField = textSizeField(() => context.editor);
		toolbar.append(styles, sizeField.field);
		divider();
		for (const [name, label, icon] of [
			["bold", germanCopy("Bold", "Fett") + keys("B"), "bold"],
			["italic", germanCopy("Italic", "Kursiv") + keys("I"), "italic"],
			[
				"underline",
				germanCopy("Underline", "Unterstreichen") + keys("U"),
				"underline",
			],
			[
				"strike",
				germanCopy("Strikethrough", "Durchstreichen") + keys("X", true),
				"strike",
			],
			["code", "Code" + keys("E"), "code"],
		] as const) {
			const mark = button(
				toolbar,
				label,
				icon,
				() => run().toggleMark(name).run(),
				() => context.editor!.isActive(name),
			);
			if (name === "bold") mark.dataset.phoneFirst = "";
		}
		// Text color and highlight from one small palette.
		const paint = button(
			toolbar,
			germanCopy("Text color and highlight", "Textfarbe und Hervorhebung"),
			undefined,
			() => {
				if (isPopOpen(colors)) return closePop(colors);
				const box = paint.getBoundingClientRect();
				showPop(
					{
						pop: colors,
						owner: paint,
						kind: "dialog",
						onClose: focusEditorOnClose,
					},
					{ left: box.left, top: box.bottom + 4 },
				);
				colors.querySelector("button")?.focus();
			},
		);
		paint.innerHTML =
			'<span class="doc-paint" aria-hidden="true"><i class="doc-paint-fill"></i><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 16.5 12 4l5.5 12.5"/><path d="M8.6 12h6.8"/></svg><i class="doc-paint-bar"></i></span>';
		paint.title = germanCopy("Color", "Farbe");
		paint.setAttribute("aria-label", paint.title);
		paint.setAttribute("aria-haspopup", "dialog");
		paintButton = paint;
		const current = () => ({
			text: String(
				context.editor?.getAttributes("textStyle").color ?? "",
			).toLowerCase(),
			highlight: String(
				context.editor?.getAttributes("highlight").color ?? "",
			).toLowerCase(),
		});
		for (const [kind, kindLabel] of [
			["Text", "Text"],
			["Highlight", germanCopy("Highlight", "Hervorhebung")],
		] as const) {
			const heading = document.createElement("p");
			heading.textContent = kindLabel;
			const grid = document.createElement("div");
			grid.className = "doc-swatches";
			grid.setAttribute("role", "group");
			grid.setAttribute("aria-label", kindLabel);
			for (const { label, name: color } of PALETTE) {
				const swatch = document.createElement("button");
				swatch.type = "button";
				swatch.className = "doc-swatch";
				swatch.dataset.color = color;
				swatch.dataset.kind = kind;
				if (kind === "Text") {
					swatch.textContent = "A";
					swatch.style.color = documentColorCss(color, "text") || "var(--fg)";
				} else if (color)
					swatch.style.backgroundColor = documentColorCss(color, "highlight")!;
				else swatch.classList.add("none");
				swatch.title =
					kind === "Highlight" && !color
						? germanCopy("Clear highlight", "Hervorhebung entfernen")
						: label;
				swatch.setAttribute("aria-label", `${kindLabel} ${label}`);
				swatch.onmousedown = (event) => event.preventDefault();
				swatch.onclick = () => {
					if (kind === "Text")
						color ? run().setColor(color).run() : run().unsetColor().run();
					else
						color
							? run().setHighlight({ color }).run()
							: run().unsetHighlight().run();
					closePop(colors, true);
				};
				grid.append(swatch);
			}
			colors.append(heading, grid);
		}
		// The open palette rings the colors in use.
		paint.addEventListener("click", () => {
			const { text, highlight } = current();
			for (const swatch of colors.querySelectorAll<HTMLElement>(".doc-swatch"))
				swatch.classList.toggle(
					"on",
					(swatch.dataset.kind === "Text" ? text : highlight) ===
						swatch.dataset.color,
				);
		});
		divider();
		for (const [name, label, icon] of [
			[
				"bulletList",
				germanCopy("Bulleted list", "Aufzählung") + keys("8", true),
				"bullets",
			],
			[
				"orderedList",
				germanCopy("Numbered list", "Nummerierte Liste") + keys("7", true),
				"numbers",
			],
			[
				"taskList",
				germanCopy("To-do list", "Aufgabenliste") + keys("9", true),
				"todo",
			],
		] as const) {
			const list = button(
				toolbar,
				label,
				icon,
				() => addList(name),
				() => context.editor!.isActive(name),
			);
			if (name !== "orderedList") list.dataset.phoneFirst = "";
		}
		divider();
		const linkButton = button(
			toolbar,
			"Link" + keys("K"),
			"link",
			() => openLink(linkButton),
			() => context.editor!.isActive("link"),
		);
		if (!visitor)
			button(toolbar, germanCopy("Image", "Bild"), "image", () =>
				imageInput.click(),
			);
		const tableButton = button(
			toolbar,
			germanCopy("Table", "Tabelle"),
			"table",
			() => openTablePicker(tableButton),
		);
		tableButton.dataset.phoneFirst = "";
		const insertButton = button(
			toolbar,
			germanCopy("Insert", "Einfügen"),
			undefined,
			() => openInsert(insertButton),
		);
		insertButton.className = "doc-insert-button";
		insertButton.dataset.phoneFirst = "";
		insertButton.setAttribute("aria-haspopup", "listbox");
		insertButton.setAttribute("aria-expanded", "false");
		insertButton.setAttribute("aria-controls", "doc-insert-list");
		const format = group(germanCopy("Formatting", "Formatierung"));
		const row = document.createElement("div");
		format.append(row);
		for (const [align, icon, label] of [
			["left", "alignLeft", germanCopy("Align left", "Linksbündig")],
			["center", "alignCenter", germanCopy("Align center", "Zentriert")],
			["right", "alignRight", germanCopy("Align right", "Rechtsbündig")],
			["justify", "alignJustify", germanCopy("Align justify", "Blocksatz")],
		] as const)
			button(
				row,
				label,
				icon,
				() => run().setTextAlign(align).run(),
				() => context.editor!.isActive({ textAlign: align }),
			);
		const raised = document.createElement("div");
		format.append(raised);
		for (const [name, label, key] of [
			["superscript", germanCopy("Superscript", "Hochstellen"), "."],
			["subscript", germanCopy("Subscript", "Tiefstellen"), ","],
		] as const)
			button(
				raised,
				label + keys(key),
				name,
				() => run().toggleMark(name).run(),
				() => context.editor!.isActive(name),
			);
		button(
			raised,
			germanCopy("Clear formatting", "Formatierung löschen") + keys("\\"),
			"eraser",
			() => clearFormatting(context.editor!),
		);
		const insert = group(germanCopy("Insert", "Einfügen"));
		button(insert, germanCopy("Note", "Hinweis"), undefined, addNote);
		button(
			insert,
			germanCopy("Collapsible section", "Aufklappbarer Abschnitt"),
			undefined,
			addSection,
		);
		button(insert, germanCopy("Divider", "Trennlinie"), undefined, () =>
			run().setHorizontalRule().run(),
		);
		button(
			insert,
			germanCopy("Page break", "Seitenumbruch") + keys("↵"),
			undefined,
			() => insertPageBreak(context.editor!),
		);
		button(
			insert,
			germanCopy("Table of contents", "Inhaltsverzeichnis"),
			undefined,
			() => run().insertContent({ type: "tableOfContents" }).run(),
		);
	} else {
		const note = document.createElement("span");
		note.className = "doc-readonly";
		note.textContent = germanCopy("Read only", "Nur lesen");
		toolbar.append(note);
	}
	const exportGroup = group(germanCopy("Export", "Exportieren"));
	for (const [format, name, options] of exports)
		button(
			exportGroup,
			format === "pdf"
				? options?.revisionHeader
					? germanCopy(
							"PDF preview with title and revision",
							"PDF-Vorschau mit Titel und Revision",
						)
					: germanCopy("PDF preview", "PDF-Vorschau")
				: name,
			undefined,
			() => exportAs(format, name, options),
		);
	// Exporting and the menu itself also work for someone who can only read.
	buttons.splice(-exports.length);
	if (openTranslation)
		button(
			menu,
			germanCopy(
				"Translate to another language",
				"In eine andere Sprache übersetzen",
			),
			undefined,
			openTranslation,
		);
	if (editable)
		button(
			menu,
			germanCopy("Keyboard shortcuts", "Tastenkürzel") + keys("/"),
			undefined,
			showShortcuts,
		);
	for (const node of menu.querySelectorAll("button"))
		node.setAttribute("role", "menuitem");
	const words = document.createElement("span");
	words.className = "doc-words";
	menu.append(words);
	// These stay in view however narrow the window is, except Headings on a phone.
	const pinned = document.createElement("span");
	pinned.className = "doc-pinned";
	toolbar.append(pinned);
	const headings = button(
		pinned,
		germanCopy("Headings", "Überschriften"),
		"headings",
		() => toggleHeadings(headings),
	);
	buttons.pop();
	headings.setAttribute("aria-haspopup", "true");
	if (innerWidth < PHONE_WIDTH) toolbar.insertBefore(headings, pinned);
	const more = button(pinned, germanCopy("More", "Mehr"), "more", () => {
		if (isPopOpen(menu)) return closePop(menu);
		words.textContent = wordCount(context.editor);
		positionMoreMenu();
		menu.scrollTop = 0;
	});
	function positionMoreMenu() {
		const box = more.getBoundingClientRect();
		const top = Math.ceil(box.bottom) + 4;
		menu.style.setProperty("--doc-more-top", `${top}px`);
		showPop(
			{
				pop: menu,
				owner: more,
				kind: "menu",
				reposition: positionMoreMenu,
				onClose: (restoreFocus) => {
					if (restoreFocus) more.focus();
				},
			},
			{ left: box.right, top, alignRight: true },
		);
	}
	buttons.pop();
	more.className = "doc-more";
	more.setAttribute("aria-haspopup", "menu");
	// Opened from the keyboard: carry on with the keyboard.
	more.addEventListener("click", (event) => {
		if (!event.detail && isPopOpen(menu))
			menu.querySelector<HTMLButtonElement>("button:enabled")?.focus();
	});

	return { blockStyle, paintButton, sizeField };
}
