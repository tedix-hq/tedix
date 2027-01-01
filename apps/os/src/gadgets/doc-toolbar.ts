import {
	buildDocToolbarCommands,
	type DocToolbarCommandsContext,
} from "./doc-toolbar-commands";

export function mountDocToolbar(
	context: DocToolbarCommandsContext & { shortcuts: HTMLElement },
) {
	const {
		focusEditorOnClose,
		mac,
		popovers: { showPop },
		shortcuts,
	} = context;
	const { blockStyle, paintButton, sizeField } = buildDocToolbarCommands(
		context,
		showShortcuts,
	);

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
				row("Highlight", combo("mod", "shift", "U")),
				row("Link", combo("mod", "K")),
				row("Superscript · subscript", combo("mod", "."), combo("mod", ",")),
				row(
					"Bigger · smaller text",
					combo("mod", "shift", "."),
					combo("mod", "shift", ","),
				),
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
				row("Indent · outdent", combo("mod", "]"), combo("mod", "[")),
				row("Page break", combo("mod", "↵")),
				heading("Move blocks"),
				row("Choose current block", combo("Esc")),
				row("Choose more blocks", combo("shift", "↑"), combo("shift", "↓")),
				row(
					"Move chosen blocks up · down",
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
				row("Comment on selected text", combo("mod", "alt", "M")),
				row("Find", combo("mod", "F")),
				row("Find and replace", combo("mod", "shift", "H")),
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

	return { blockStyle, paintButton, sizeField, showShortcuts };
}
