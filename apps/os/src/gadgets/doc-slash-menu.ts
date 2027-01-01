import { applyDocumentStyle, type Editor } from "./doc-engine";
import { insertPageBreak } from "./doc-insert";
import { insertDocumentField } from "./doc-look";
import type { DocPopovers } from "./doc-popovers";

export function createDocSlashMenu(context: {
	editor: Editor | undefined;
	run: () => ReturnType<Editor["chain"]>;
	popovers: DocPopovers;
	addList: (name: "bulletList" | "orderedList" | "taskList") => unknown;
	slash: HTMLElement;
	visitor: boolean;
	imageInput: HTMLInputElement;
	chooseWorkspaceFile: () => Promise<void>;
	canPasteChart: () => boolean;
	showChartHelp: (text: string) => void;
}) {
	const {
		run,
		popovers: { showPop, closePop },
		addList,
		slash,
		visitor,
		imageInput,
		chooseWorkspaceFile,
	} = context;
	const chartHelp =
		"In Sheets, choose Copy on the chart. Return here and paste to add a snapshot.";
	const addTable = () =>
		run().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run();
	/**
	 * What "/" offers: each block kind with its tile, the Markdown that also
	 * makes it, and the extra words it answers to.
	 */
	const inserts: {
		label: string;
		tile: string;
		hint?: string;
		description?: string;
		available?: () => boolean;
		words: string;
		add: () => unknown;
	}[] = [
		{
			label: "Text",
			tile: "T",
			words: "paragraph plain normal",
			add: () => applyDocumentStyle(context.editor!, "paragraph"),
		},
		{
			label: "To-do list",
			tile: "☐",
			hint: "[]",
			words: "todo checkbox task checklist",
			add: () => addList("taskList"),
		},
		{
			label: "Bulleted list",
			tile: "•",
			hint: "-",
			words: "bullet unordered list",
			add: () => addList("bulletList"),
		},
		{
			label: "Numbered list",
			tile: "1.",
			hint: "1.",
			words: "number ordered list",
			add: () => addList("orderedList"),
		},
		{
			label: "Table",
			tile: "▦",
			hint: "| |",
			words: "grid rows columns cells spreadsheet",
			add: addTable,
		},
		{
			label: "Chart from Sheets",
			tile: "▥",
			description: chartHelp,
			words: "graph spreadsheet snapshot copy paste",
			available: context.canPasteChart,
			add: () => context.showChartHelp(chartHelp),
		},
		{
			label: "Heading 1",
			tile: "H1",
			hint: "#",
			words: "title heading large",
			add: () => applyDocumentStyle(context.editor!, "1"),
		},
		{
			label: "Heading 2",
			tile: "H2",
			hint: "##",
			words: "heading subtitle medium",
			add: () => applyDocumentStyle(context.editor!, "2"),
		},
		{
			label: "Heading 3",
			tile: "H3",
			hint: "###",
			words: "heading small subheading",
			add: () => applyDocumentStyle(context.editor!, "3"),
		},
		{
			label: "Quote",
			tile: "❝",
			hint: ">",
			words: "blockquote citation",
			add: () => applyDocumentStyle(context.editor!, "quote"),
		},
		{
			label: "Code block",
			tile: "{ }",
			hint: "```",
			words: "pre snippet monospace",
			add: () => applyDocumentStyle(context.editor!, "code"),
		},
		{
			label: "Divider",
			tile: "—",
			hint: "---",
			words: "hr line rule separator",
			add: () => run().setHorizontalRule().run(),
		},
		{
			label: "Page break",
			tile: "⤓",
			words: "new page print pdf",
			add: () => insertPageBreak(context.editor!),
		},
		{
			label: "Table of contents",
			tile: "≡",
			words: "toc outline headings index overview",
			add: () => run().insertContent({ type: "tableOfContents" }).run(),
		},
		{
			label: "Text field",
			tile: "{ }",
			words: "template placeholder fill customer name number variable",
			add: () => insertDocumentField(context.editor!, "text"),
		},
		{
			label: "Date field",
			tile: "31",
			words: "template placeholder fill day field",
			add: () => insertDocumentField(context.editor!, "date"),
		},
		...(visitor
			? []
			: [
					{
						label: "Image",
						tile: "▣",
						words: "picture photo upload media",
						add: () => imageInput.click(),
					},
					{
						label: "Workspace file",
						tile: "▤",
						words: "embed attachment media video audio",
						add: () => void chooseWorkspaceFile(),
					},
				]),
	];
	/** Label starts first, then a word of the label, then anywhere in label and words. */
	function slashMatches(query: string) {
		const q = query.toLowerCase().trim();
		const available = inserts.filter((item) => item.available?.() ?? true);
		if (!q) return available;
		return available
			.map((item) => {
				const label = item.label.toLowerCase();
				const score = label.startsWith(q)
					? 0
					: label.split(" ").some((word) => word.startsWith(q))
						? 1
						: `${label} ${item.words}`.includes(q)
							? 2
							: -1;
				return { item, score };
			})
			.filter((entry) => entry.score >= 0)
			.sort((a, b) => a.score - b.score)
			.map((entry) => entry.item);
	}
	// Where the "/" that opened the list is, where it was dismissed, the
	// highlighted choice, the filter it was made under, and the matches.
	let slashLine = -1,
		slashOff = -1,
		slashPick = 0,
		slashQuery = "",
		slashFound: typeof inserts = [];
	let insertButton: HTMLElement | undefined;
	/** Open, filter or close the insert list to match the text before the caret. */
	function slashSync() {
		if (!context.editor || insertButton) return;
		const { $from, empty } = context.editor.state.selection,
			line = $from.parent;
		const inTable = (() => {
			for (let depth = $from.depth; depth > 0; depth--)
				if (/^table(Cell|Header)$/.test($from.node(depth).type.name))
					return true;
			return false;
		})();
		// "/" at the start of a line or after a space, outside code and tables.
		const head =
			empty &&
			context.editor.isEditable &&
			line.isTextblock &&
			line.type.name !== "codeBlock" &&
			!inTable
				? line.textBetween(0, $from.parentOffset, undefined, "\ufffc")
				: "";
		const typed = /(^|\s)\/([^\n]*)$/.exec(head);
		const query = typed?.[2] ?? "";
		const valid = !!typed && query.length <= 24 && !/^\s|\s\s/.test(query);
		const at = valid ? $from.pos - query.length - 1 : -1;
		if (slashOff !== at) slashOff = -1;
		const found = at < 0 || slashOff === at ? [] : slashMatches(query);
		if (at < 0 || slashOff === at || (!found.length && query.length > 4)) {
			slashLine = -1;
			slashFound = [];
			closePop(slash);
			return;
		}
		if (slashLine !== at || slashQuery !== query) slashPick = 0;
		slashLine = at;
		slashQuery = query;
		slashFound = found;
		slashPick = Math.min(slashPick, Math.max(0, found.length - 1));
		renderOptions();
		let left = 16,
			top = 52;
		try {
			const box = context.editor.view.coordsAtPos(at);
			left = box.left;
			top = box.bottom + 6;
		} catch {
			// No layout to measure: open under the toolbar.
		}
		showPop(
			{
				pop: slash,
				kind: "slash",
				// Transactions at the same slash must not reopen a dismissed list.
				onClose: () => {
					slashOff = slashLine;
				},
			},
			{ left, top },
		);
		slash.children[slashPick]?.scrollIntoView?.({ block: "nearest" });
	}
	function renderOptions() {
		slash.replaceChildren(
			...(slashFound.length
				? slashFound.map((item, index) => {
						const node = document.createElement("button");
						node.type = "button";
						node.id = `doc-insert-option-${index}`;
						node.tabIndex = -1;
						node.setAttribute("role", "option");
						node.innerHTML =
							'<span class="doc-tile"></span><span class="doc-mi"></span><span class="doc-md"></span>';
						node.children[0]!.textContent = item.tile;
						node.children[1]!.textContent = item.label;
						node.children[2]!.textContent = item.hint ?? "";
						if (item.description) {
							const detail = document.createElement("span");
							detail.className = "doc-insert-description";
							detail.textContent = item.description;
							node.children[1]!.append(detail);
						}
						node.onmousedown = (event) => event.preventDefault();
						node.onmousemove = () => {
							if (slashPick === index) return;
							selectOption(index);
						};
						node.onclick = () => chooseSlash(item);
						return node;
					})
				: [
						Object.assign(document.createElement("div"), {
							className: "doc-mempty",
							textContent: "No blocks found",
						}),
					]),
		);
		selectOption(slashPick);
	}

	function selectOption(index: number) {
		slashPick = index;
		for (const [at, option] of [...slash.children].entries())
			if (option.getAttribute("role") === "option")
				option.setAttribute("aria-selected", String(at === index));
		const option = slash.children[index];
		if (slashFound.length && option)
			slash.setAttribute("aria-activedescendant", option.id);
		else slash.removeAttribute("aria-activedescendant");
	}

	function openInsert(owner: HTMLElement) {
		if (!context.editor?.isEditable) return;
		if (insertButton) return closePop(slash, true);
		closePop(slash);
		insertButton = owner;
		slashFound = slashMatches("");
		slashPick = 0;
		renderOptions();
		owner.setAttribute("aria-expanded", "true");
		const { left, bottom } = owner.getBoundingClientRect();
		showPop(
			{
				pop: slash,
				owner,
				kind: "slash",
				onClose: (restoreFocus) => {
					insertButton = undefined;
					owner.setAttribute("aria-expanded", "false");
					if (restoreFocus) owner.focus({ preventScroll: true });
				},
			},
			{ left, top: bottom + 4 },
		);
		slash.scrollTop = 0;
		slash.focus({ preventScroll: true });
	}

	function chooseSlash(item: (typeof inserts)[number]) {
		if (!context.editor?.isEditable) return closePop(slash);
		const from = insertButton ? -1 : slashLine;
		const to = context.editor.state.selection.from;
		slashLine = -1;
		closePop(slash, from < 0);
		// Only the typed trigger has text to remove.
		if (from >= 0) run().deleteRange({ from, to }).run();
		item.add();
	}

	function handleSlashKey(key: string) {
		const choices = slashFound.length;
		if (key === "tab" && insertButton) {
			closePop(slash, true);
			return false;
		}
		if (key === "escape") {
			closePop(slash, true);
		} else if (key.startsWith("arrow")) {
			if (choices) {
				selectOption(
					(slashPick + (key === "arrowdown" ? 1 : choices - 1)) % choices,
				);
				slash.children[slashPick]?.scrollIntoView?.({ block: "nearest" });
			}
		} else if (slashFound[slashPick]) chooseSlash(slashFound[slashPick]!);
		else {
			// Nothing to choose: the list closes and the key does its usual job.
			closePop(slash);
			return false;
		}
		return true;
	}

	return { slashSync, handleSlashKey, openInsert };
}
