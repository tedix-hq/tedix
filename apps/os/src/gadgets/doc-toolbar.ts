import {
	DOCUMENT_COLOR_OPTIONS,
	documentColorCss,
} from "@tedix/api-contract/utils/os-document";
import { applyDocumentStyle, type Editor } from "./doc-engine";
import { editorIcon, type EditorIcon } from "./editor-icons";
import type { createDocExport } from "./doc-export";
import type { DocPopovers } from "./doc-popovers";

const PALETTE = [{ label: "Default", name: "" }, ...DOCUMENT_COLOR_OPTIONS];

export function mountDocToolbar(context: {
	editor: Editor | undefined;
	run: () => ReturnType<Editor["chain"]>;
	popovers: DocPopovers;
	focusEditorOnClose: (restoreFocus: boolean) => void;
	addList: (name: "bulletList" | "orderedList" | "taskList") => unknown;
	toolbar: HTMLElement;
	menu: HTMLElement;
	colors: HTMLElement;
	shortcuts: HTMLElement;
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
	openTablePicker: (anchor: HTMLElement) => void;
	docExport: ReturnType<typeof createDocExport>;
}) {
	const {
		run,
		popovers: { showPop, closePop, isPopOpen },
		focusEditorOnClose,
		addList,
		toolbar,
		menu,
		colors,
		shortcuts,
		imageInput,
		editable,
		visitor,
		mac,
		controls,
		buttons,
		openLink,
		openTablePicker,
		docExport: { exportAs, exports },
	} = context;
	let blockStyle: HTMLSelectElement | undefined;
	let paintButton: HTMLButtonElement | undefined;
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
	const divider = (target: HTMLElement = toolbar) => {
		const line = document.createElement(target === menu ? "hr" : "span");
		line.className = "doc-sep";
		line.setAttribute("aria-hidden", "true");
		target.append(line);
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
	if (editable) {
		button(
			toolbar,
			"Undo" + keys("Z"),
			"undo",
			() => run().undo().run(),
			undefined,
			() => context.editor!.can().undo(),
		);
		button(
			toolbar,
			"Redo" + keys("Z", true),
			"redo",
			() => run().redo().run(),
			undefined,
			() => context.editor!.can().redo(),
		);
		divider();
		const styles = (blockStyle = document.createElement("select"));
		styles.setAttribute("aria-label", "Block style");
		for (const [value, text] of [
			["paragraph", "Text"],
			["title", "Title"],
			["1", "Heading 1"],
			["2", "Heading 2"],
			["3", "Heading 3"],
			["quote", "Quote"],
			["code", "Code block"],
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
		toolbar.append(styles);
		divider();
		for (const [name, label, icon] of [
			["bold", "Bold" + keys("B"), "bold"],
			["italic", "Italic" + keys("I"), "italic"],
			["underline", "Underline" + keys("U"), "underline"],
			["strike", "Strikethrough" + keys("X", true), "strike"],
			["code", "Code" + keys("E"), "code"],
		] as const)
			button(
				toolbar,
				label,
				icon,
				() => run().toggleMark(name).run(),
				() => context.editor!.isActive(name),
			);
		// Text color and highlight from one small palette.
		const paint = button(toolbar, "Text color and highlight", undefined, () => {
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
		});
		paint.innerHTML =
			'<span class="doc-paint" aria-hidden="true"><i class="doc-paint-fill"></i><svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 16.5 12 4l5.5 12.5"/><path d="M8.6 12h6.8"/></svg><i class="doc-paint-bar"></i></span>';
		paint.title = "Color";
		paint.setAttribute("aria-label", "Color");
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
		for (const kind of ["Text", "Highlight"] as const) {
			const heading = document.createElement("p");
			heading.textContent = kind;
			const grid = document.createElement("div");
			grid.className = "doc-swatches";
			grid.setAttribute("role", "group");
			grid.setAttribute("aria-label", kind);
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
					kind === "Highlight" && !color ? "Clear highlight" : label;
				swatch.setAttribute("aria-label", `${kind} ${label}`);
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
			["bulletList", "Bulleted list" + keys("8", true), "bullets"],
			["orderedList", "Numbered list" + keys("7", true), "numbers"],
			["taskList", "To-do list" + keys("9", true), "todo"],
		] as const)
			button(
				toolbar,
				label,
				icon,
				() => addList(name),
				() => context.editor!.isActive(name),
			);
		divider();
		const linkButton = button(
			toolbar,
			"Link" + keys("K"),
			"link",
			() => openLink(linkButton),
			() => context.editor!.isActive("link"),
		);
		if (!visitor) button(toolbar, "Image", "image", () => imageInput.click());
		const tableButton = button(toolbar, "Table", "table", () =>
			openTablePicker(tableButton),
		);
		const row = document.createElement("div");
		row.setAttribute("role", "group");
		menu.append(row);
		for (const [align, icon] of [
			["left", "alignLeft"],
			["center", "alignCenter"],
			["right", "alignRight"],
			["justify", "alignJustify"],
		] as const)
			button(
				row,
				`Align ${align}`,
				icon,
				() => run().setTextAlign(align).run(),
				() => context.editor!.isActive({ textAlign: align }),
			);
		divider(menu);
		button(menu, "Note", undefined, addNote);
		button(menu, "Collapsible section", undefined, addSection);
		button(menu, "Divider", undefined, () => run().setHorizontalRule().run());
		divider(menu);
		button(menu, "Keyboard shortcuts" + keys("/"), undefined, showShortcuts);
		divider(menu);
	} else {
		const note = document.createElement("span");
		note.className = "doc-readonly";
		note.textContent = "Read only";
		toolbar.append(note);
	}
	for (const [format, name, revisionHeader] of exports)
		button(menu, `Export as ${name}`, undefined, () =>
			exportAs(format, name, revisionHeader),
		);
	// Exporting and the menu itself also work for someone who can only read.
	buttons.splice(-exports.length);
	for (const node of menu.querySelectorAll("button"))
		node.setAttribute("role", "menuitem");
	const more = button(toolbar, "More", "more", () => {
		if (isPopOpen(menu)) return closePop(menu);
		const box = more.getBoundingClientRect();
		showPop(
			{ pop: menu, owner: more, kind: "menu", onClose: focusEditorOnClose },
			{ left: box.right, top: box.bottom + 4, alignRight: true },
		);
	});
	buttons.pop();
	more.className = "doc-more";
	more.setAttribute("aria-haspopup", "menu");
	// Opened from the keyboard: carry on with the keyboard.
	more.addEventListener("click", (event) => {
		if (!event.detail && isPopOpen(menu)) menu.querySelector("button")?.focus();
	});
	/** The keyboard shortcuts sheet: every key, and the Markdown that types blocks. */
	function showShortcuts() {
		const chip = (text: string, md = false) => {
			const node = document.createElement("span");
			node.className = md ? "doc-chip md" : "doc-chip";
			node.textContent = text;
			return node;
		};
		const combo = (...parts: string[]) =>
			mac
				? parts
						.map(
							(part) =>
								({ mod: "⌘", shift: "⇧", alt: "⌥" })[part as "mod"] ?? part,
						)
						.join("")
				: parts
						.map(
							(part) =>
								({ mod: "Ctrl", shift: "Shift", alt: "Alt" })[part as "mod"] ??
								part,
						)
						.join("+");
		const row = (label: string, ...combos: string[]) => {
			const line = document.createElement("div");
			line.className = "doc-krow";
			const name = document.createElement("span");
			name.textContent = label;
			const chips = document.createElement("span");
			chips.className = "doc-chips";
			chips.append(...combos.map((text) => chip(text)));
			line.append(name, chips);
			return line;
		};
		const md = (label: string, ...tokens: string[]) => {
			const line = row(label);
			line.lastElementChild!.append(...tokens.map((text) => chip(text, true)));
			return line;
		};
		const heading = (text: string) => {
			const node = document.createElement("h3");
			node.textContent = text;
			return node;
		};
		const column = (...children: HTMLElement[]) => {
			const node = document.createElement("div");
			node.append(...children);
			return node;
		};
		const title = document.createElement("h2");
		title.textContent = "Keyboard shortcuts";
		const sub = document.createElement("p");
		sub.className = "doc-sub";
		sub.textContent =
			"Press / on a blank line to choose a block. Use its handle to move it.";
		const columns = document.createElement("div");
		columns.className = "doc-sheet-cols";
		columns.append(
			column(
				heading("Text style"),
				row("Bold", combo("mod", "B")),
				row("Italic", combo("mod", "I")),
				row("Underline", combo("mod", "U")),
				row("Strikethrough", combo("mod", "shift", "X")),
				row("Inline code", combo("mod", "E")),
				row("Highlight", combo("mod", "shift", "H")),
				row("Link", combo("mod", "K")),
				row("Clear formatting", combo("mod", "\\")),
				heading("Block types"),
				row("Text", combo("mod", "alt", "0")),
				row(
					"Heading 1 · 2 · 3",
					combo("mod", "alt", "1"),
					combo("mod", "alt", "2"),
					combo("mod", "alt", "3"),
				),
				row("Bulleted list", combo("mod", "shift", "8")),
				row("Numbered list", combo("mod", "shift", "7")),
				row("To-do list", combo("mod", "shift", "9")),
				row("Toggle a to-do", combo("mod", "↵")),
				row("Change list level", combo("Tab"), combo("shift", "Tab")),
				heading("Move blocks"),
				row("Choose current block", combo("Esc")),
				row("Choose more blocks", combo("shift", "↑"), combo("shift", "↓")),
				row(
					"Shift blocks up · down",
					combo("alt", "shift", "↑"),
					combo("alt", "shift", "↓"),
				),
				row("Duplicate", combo("mod", "D")),
				row("Remove chosen blocks", mac ? "⌫" : "Del"),
			),
			column(
				heading("Short text patterns"),
				md("Heading 1 · 2 · 3", "#", "##", "###"),
				md("Bulleted list", "-"),
				md("Numbered list", "1."),
				md("To-do list", "[]", "- [ ]"),
				md("Quote", ">"),
				md("Code block", "```"),
				md("Divider", "---"),
				md("Bold · italic", "**text**", "*text*"),
				md("Code · strike", "`code`", "~~text~~"),
				md("Make arrows · long dash", "->", "--"),
				md("Start table, then ↵", "| a | b |"),
				heading("Work with tables"),
				row("Go to next · prior cell", combo("Tab"), combo("shift", "Tab")),
				row("Go down · add row", combo("↵")),
				row("Add line inside cell", combo("shift", "↵")),
				heading("Other"),
				md("Open block menu", "/"),
				row("Save now", combo("mod", "S")),
				row(
					"Undo · redo",
					combo("mod", "Z"),
					mac ? combo("mod", "shift", "Z") : combo("mod", "Y"),
				),
				row("Show these shortcuts", combo("mod", "/")),
			),
		);
		const card = document.createElement("div");
		card.className = "doc-sheet";
		card.setAttribute("role", "dialog");
		card.setAttribute("aria-label", "Keyboard shortcuts");
		card.append(title, sub, columns);
		shortcuts.replaceChildren(card);
		showPop({
			pop: shortcuts,
			kind: "dialog",
			content: card,
			onClose: focusEditorOnClose,
		});
	}

	return { blockStyle, paintButton, showShortcuts };
}
