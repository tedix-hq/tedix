import { TextSelection } from "@tiptap/pm/state";
import {
	blockSelection,
	blocks,
	clearBlockSelection,
	deleteUnit,
	duplicateUnit,
	moveUnit,
	setBlockSelection,
	unitAt,
	type Unit,
} from "./doc-blocks";
import {
	applyDocumentStyle,
	currentDocumentStyle,
	type Editor,
} from "./doc-engine";
import type { DocPopovers } from "./doc-popovers";

export function mountDocBlockHandles(context: {
	editor: Editor | undefined;
	popovers: DocPopovers;
	addList: (name: "bulletList" | "orderedList" | "taskList") => unknown;
	page: HTMLElement;
	blockMenu: HTMLElement;
	copyHeadingLink?: (unit: Unit) => void;
	handle: HTMLButtonElement;
	addButton: HTMLButtonElement;
	gutter: HTMLElement;
	ghost: HTMLElement;
	drop: HTMLElement;
	mac: boolean;
}) {
	const {
		popovers: { showPop, closePop, isPopOpen },
		addList,
		page,
		blockMenu,
		handle,
		addButton,
		gutter,
		ghost,
		drop,
		mac,
	} = context;
	// ---- Block handles: "+" adds a block, the grip drags or opens the menu ----
	/** The block (a top-level block or list item) at a height on screen, with its element. */
	function unitAtY(clientY: number) {
		if (!context.editor) return undefined;
		const box = context.editor.view.dom.getBoundingClientRect();
		const found = context.editor.view.posAtCoords({
			left: box.left + 8,
			top: Math.max(box.top + 1, Math.min(box.bottom - 1, clientY)),
		});
		if (!found) return undefined;
		const unit = unitAt(
			context.editor,
			found.inside >= 0 ? found.inside + 1 : found.pos,
		);
		const dom = unit && context.editor.view.nodeDOM(unit.pos);
		return unit && dom instanceof HTMLElement ? { unit, dom } : undefined;
	}
	let hovered: { unit: Unit; dom: HTMLElement } | undefined;
	/** Put the "+" and grip beside a block, centred on its first line. */
	function showHandles(target: { unit: Unit; dom: HTMLElement }) {
		hovered = target;
		const content = context.editor!.view.dom.getBoundingClientRect(),
			box = target.dom.getBoundingClientRect();
		const line = parseFloat(getComputedStyle(target.dom).lineHeight) || 24;
		gutter.hidden = false;
		gutter.style.top = `${box.top + scrollY + Math.max(0, (Math.min(line, box.height) - 24) / 2)}px`;
		gutter.style.left = `${Math.max(2, content.left + scrollX - 12 - 41)}px`;
		// No room for "+" in a narrow window.
		addButton.hidden = content.left < 60;
		requestAnimationFrame(() => gutter.classList.add("on"));
	}
	function hideHandles() {
		gutter.classList.remove("on");
		gutter.hidden = true;
		hovered = undefined;
	}
	page.addEventListener("mousemove", (event) => {
		if (!context.editor?.isEditable || drag || isPopOpen(blockMenu) || sweep)
			return;
		if (gutter.contains(event.target as Node)) return;
		const target = unitAtY(event.clientY);
		if (target) showHandles(target);
	});
	page.addEventListener("mouseleave", (event) => {
		if (
			!drag &&
			!gutter.contains(event.relatedTarget as Node) &&
			!isPopOpen(blockMenu)
		)
			hideHandles();
	});
	// Typing hides the handles until the mouse moves again.
	page.addEventListener("keydown", () => {
		if (!drag) hideHandles();
	});
	handle.addEventListener("mouseenter", () =>
		hovered?.dom.classList.add("doc-grip-hover"),
	);
	handle.addEventListener("mouseleave", () =>
		hovered?.dom.classList.remove("doc-grip-hover"),
	);
	addButton.onmousedown = (event) => event.preventDefault();
	addButton.onclick = (event) => {
		if (!context.editor || !hovered) return;
		// A new empty line below (or above with Alt), then the / menu on it.
		const { unit } = hovered;
		const at = event.altKey ? unit.pos : unit.pos + unit.node.nodeSize;
		const type =
			unit.depth > 1 ? unit.node.type : context.editor.schema.nodes.paragraph!;
		const created =
			unit.depth > 1
				? type.createAndFill()!
				: context.editor.schema.nodes.paragraph!.create();
		const tr = context.editor.state.tr.insert(at, created);
		tr.setSelection(TextSelection.near(tr.doc.resolve(at + 1)));
		context.editor.view.dispatch(tr);
		context.editor.commands.focus();
		context.editor.commands.insertContent("/");
		hideHandles();
	};
	let drag:
		| {
				units: Unit[];
				moved: boolean;
				y: number;
				x: number;
				to: number;
				from: { left: number; top: number };
				dims: HTMLElement[];
		  }
		| undefined;
	handle.onmousedown = (event) => event.preventDefault();
	handle.onpointerdown = (event) => {
		if (!context.editor?.isEditable || !hovered || event.button !== 0) return;
		event.preventDefault();
		// Dragging from a block selection moves the selected blocks together.
		const range = blockSelection(context.editor);
		const index = context.editor.state.doc.resolve(hovered.unit.pos).index(0);
		const units =
			range &&
			hovered.unit.depth === 1 &&
			index >= range.from &&
			index <= range.to
				? Array.from({ length: range.to - range.from + 1 }, (_, i) =>
						unitAt(
							context.editor!,
							blocks.blockStart(context.editor!, range.from + i) + 1,
						)!,
					)
				: [hovered.unit];
		const box = hovered.dom.getBoundingClientRect();
		drag = {
			units,
			moved: false,
			y: event.clientY,
			x: event.clientX,
			to: -1,
			from: { left: box.left, top: box.top },
			dims: [],
		};
		handle.setPointerCapture?.(event.pointerId);
		handle.onpointermove = (move) => moveDrag(move);
		handle.onpointerup = handle.onpointercancel = (end) =>
			endDrag(end.type === "pointerup");
	};
	/** Follow the pointer with a card of the block, and show where it would land. */
	function moveDrag(move: PointerEvent) {
		if (!drag || !context.editor) return;
		if (!drag.moved && Math.abs(move.clientY - drag.y) < 4) return;
		if (!drag.moved) {
			drag.moved = true;
			const first = context.editor.view.nodeDOM(
				drag.units[0]!.pos,
			) as HTMLElement;
			ghost.replaceChildren(first.cloneNode(true));
			if (drag.units.length > 1) {
				const badge = document.createElement("span");
				badge.className = "doc-ghost-count";
				badge.textContent = String(drag.units.length);
				ghost.append(badge);
			}
			ghost.style.width = `${first.getBoundingClientRect().width}px`;
			ghost.hidden = false;
			for (const unit of drag.units) {
				const dom = context.editor.view.nodeDOM(unit.pos);
				if (dom instanceof HTMLElement) {
					dom.classList.add("doc-dragging");
					drag.dims.push(dom);
				}
			}
			hideHandles();
		}
		// The card rides the pointer, with a little sideways give.
		ghost.style.left = `${drag.from.left + (move.clientX - drag.x) * 0.1}px`;
		ghost.style.top = `${drag.from.top + move.clientY - drag.y}px`;
		// Near the window's top or bottom, the page scrolls along.
		if (move.clientY < 64) scrollBy(0, -12);
		else if (move.clientY > innerHeight - 64) scrollBy(0, 12);
		const target = unitAtY(move.clientY);
		const lead = drag.units[0]!;
		const leadIndex = context.editor.state.doc
			.resolve(lead.pos)
			.index(lead.depth - 1);
		if (!target || target.unit.depth !== lead.depth)
			return (drop.hidden = true);
		const box = target.dom.getBoundingClientRect();
		const after = move.clientY > box.top + box.height / 2;
		const index = context.editor.state.doc
			.resolve(target.unit.pos)
			.index(target.unit.depth - 1);
		const sameParent =
			context.editor.state.doc.resolve(target.unit.pos).start() ===
			context.editor.state.doc.resolve(lead.pos).start();
		drag.to = sameParent ? index + (after ? 1 : 0) : -1;
		// No line where dropping would change nothing.
		const size = drag.units.length;
		if (drag.to < 0 || (drag.to >= leadIndex && drag.to <= leadIndex + size))
			return (drop.hidden = true);
		const lane = target.dom.getBoundingClientRect();
		drop.hidden = false;
		drop.style.left = `${lane.left + scrollX}px`;
		drop.style.width = `${lane.width}px`;
		drop.style.top = `${(after ? box.bottom : box.top) + scrollY - 1}px`;
	}
	/** Drop the dragged blocks, or open the menu when the grip was only clicked. */
	function endDrag(dropped: boolean) {
		if (!drag || !context.editor) return;
		const { units, moved, to, dims } = drag;
		handle.onpointermove = handle.onpointerup = handle.onpointercancel = null;
		drag = undefined;
		ghost.hidden = true;
		ghost.replaceChildren();
		drop.hidden = true;
		for (const dom of dims) dom.classList.remove("doc-dragging");
		if (!moved) {
			const lead = units[0]!;
			if (lead.depth === 1) {
				const index = context.editor.state.doc.resolve(lead.pos).index(0);
				if (!blockSelection(context.editor))
					setBlockSelection(context.editor, { anchor: index, head: index });
			}
			return openBlockMenu(lead);
		}
		if (!dropped || to < 0) return;
		if (units.length === 1) moveUnit(context.editor, units[0]!, to);
		else {
			// Several selected blocks move as one, one step at a time.
			const range = blockSelection(context.editor)!;
			const steps = to > range.to ? to - range.to - 1 : to - range.from;
			for (let step = 0; step < Math.abs(steps); step++)
				blocks.moveSelected(context.editor, steps < 0 ? -1 : 1);
		}
		context.editor.commands.focus();
	}
	// Esc cancels a drag.
	document.addEventListener("keydown", (event) => {
		if (event.key === "Escape" && drag) {
			event.preventDefault();
			drag.moved && (drag.to = -1);
			endDrag(false);
		}
	});
	// Keyboard users reach the same menu from the grip.
	handle.onkeydown = (event) => {
		if ((event.key === "Enter" || event.key === " ") && hovered) {
			event.preventDefault();
			openBlockMenu(hovered.unit);
		}
	};
	/** The kinds a block can turn into, as tiles. */
	const TURN_INTO: [string, string, () => unknown][] = [
		["Text", "T", () => applyDocumentStyle(context.editor!, "paragraph")],
		["Heading 1", "H1", () => applyDocumentStyle(context.editor!, "1")],
		["Heading 2", "H2", () => applyDocumentStyle(context.editor!, "2")],
		["Heading 3", "H3", () => applyDocumentStyle(context.editor!, "3")],
		["Bulleted list", "•", () => addList("bulletList")],
		["Numbered list", "1.", () => addList("orderedList")],
		["To-do list", "☐", () => addList("taskList")],
		["Quote", "❝", () => applyDocumentStyle(context.editor!, "quote")],
		["Code block", "{ }", () => applyDocumentStyle(context.editor!, "code")],
	];
	/** The actions for a block, or for the selected blocks. */
	function openBlockMenu(unit: Unit) {
		if (!context.editor) return;
		const range = blockSelection(context.editor);
		const count = range ? range.to - range.from + 1 : 1;
		const several = count > 1;
		const header = document.createElement("p");
		header.textContent = several ? `Turn ${count} blocks into` : "Turn into";
		const grid = document.createElement("div");
		grid.className = "doc-turn";
		const current = currentDocumentStyle(context.editor);
		for (const [name, tile, apply] of TURN_INTO) {
			const item = document.createElement("button");
			item.type = "button";
			item.setAttribute("role", "menuitem");
			item.title = name;
			item.setAttribute("aria-label", name);
			item.textContent = tile;
			if (
				!several &&
				name ===
					(
						{
							paragraph: "Text",
							"1": "Heading 1",
							"2": "Heading 2",
							"3": "Heading 3",
							quote: "Quote",
							code: "Code block",
						} as Record<string, string>
					)[current]
			)
				item.setAttribute("aria-current", "true");
			item.onmousedown = (event) => event.preventDefault();
			item.onclick = () => {
				const first = range
					? blocks.blockStart(context.editor!, range.from)
					: unit.pos;
				const last = range
					? blocks.blockStart(context.editor!, range.to + 1) - 1
					: unit.pos + unit.node.nodeSize - 1;
				setBlockSelection(context.editor!, null);
				context
					.editor!.chain()
					.focus()
					.setTextSelection({
						from: first + 1,
						to: Math.max(first + 1, last - 1),
					})
					.run();
				apply();
				closePop(blockMenu);
			};
			grid.append(item);
		}
		const action = (
			label: string,
			keysLabel: string,
			run: () => unknown,
			danger = false,
		) => {
			const item = document.createElement("button");
			item.type = "button";
			item.setAttribute("role", "menuitem");
			item.className = danger ? "doc-danger" : "";
			item.innerHTML = "<span></span><kbd></kbd>";
			item.children[0]!.textContent = label;
			item.children[1]!.textContent = keysLabel;
			item.onmousedown = (event) => event.preventDefault();
			item.onclick = () => {
				run();
				closePop(blockMenu);
				hideHandles();
			};
			return item;
		};
		const mod = mac ? "⌘" : "Ctrl+",
			alt = mac ? "⌥⇧" : "Alt+Shift+";
		const items: HTMLElement[] = [
			action("Duplicate", `${mod}D`, () =>
				several
					? blocks.duplicateSelected(context.editor!)
					: duplicateUnit(context.editor!, unit),
			),
			action("Move up", `Esc, ${alt}↑`, () =>
				several || unit.depth === 1
					? (blockSelection(context.editor!) ||
							setBlockSelection(context.editor!, {
								anchor: context.editor!.state.doc.resolve(unit.pos).index(0),
								head: context.editor!.state.doc.resolve(unit.pos).index(0),
							}),
						blocks.moveSelected(context.editor!, -1))
					: moveUnit(
							context.editor!,
							unit,
							context.editor!.state.doc.resolve(unit.pos).index() - 1,
						),
			),
			action("Move down", `Esc, ${alt}↓`, () =>
				several || unit.depth === 1
					? (blockSelection(context.editor!) ||
							setBlockSelection(context.editor!, {
								anchor: context.editor!.state.doc.resolve(unit.pos).index(0),
								head: context.editor!.state.doc.resolve(unit.pos).index(0),
							}),
						blocks.moveSelected(context.editor!, 1))
					: moveUnit(
							context.editor!,
							unit,
							context.editor!.state.doc.resolve(unit.pos).index() + 2,
						),
			),
			...([-1, 1] as const).flatMap((by) => {
				if (several || unit.depth !== 1) return [];
				const { doc } = context.editor!.state;
				const index = doc.resolve(unit.pos).index(0);
				return blocks.sectionTarget(doc, index, by) === undefined
					? []
					: [
							action(`Move section ${by < 0 ? "up" : "down"}`, "", () =>
								blocks.moveSection(context.editor!, index, by),
							),
						];
			}),
			action("Copy", `${mod}C`, () => {
				const from = range
					? blocks.blockStart(context.editor!, range.from)
					: unit.pos;
				const to = range
					? blocks.blockStart(context.editor!, range.to + 1)
					: unit.pos + unit.node.nodeSize;
				void navigator.clipboard?.writeText(
					context.editor!.state.doc.textBetween(from, to, "\n\n"),
				);
			}),
		];
		if (
			!several &&
			unit.node.type.name === "heading" &&
			context.copyHeadingLink
		)
			items.push(action("Copy link", "", () => context.copyHeadingLink!(unit)));
		// A table also offers its header row and even widths.
		const table =
			!several && unit.node.type.name === "table" ? unit.node : undefined;
		if (table) {
			const header = table.firstChild?.firstChild?.type.name === "tableHeader";
			items.push(
				action(`${header ? "✓ " : ""}Header row`, "", () => {
					context
						.editor!.chain()
						.focus()
						.setTextSelection(unit.pos + 4)
						.toggleHeaderRow()
						.run();
				}),
			);
			let widths = false;
			table.descendants((node) => {
				if (
					Array.isArray(node.attrs.colwidth) &&
					node.attrs.colwidth.some(Boolean)
				)
					widths = true;
			});
			if (widths)
				items.push(
					action("Even column widths", "", () => {
						const tr = context.editor!.state.tr;
						table.descendants((node, offset) => {
							if (node.attrs.colwidth)
								tr.setNodeMarkup(unit.pos + 1 + offset, undefined, {
									...node.attrs,
									colwidth: null,
								});
						});
						context.editor!.view.dispatch(tr);
					}),
				);
		}
		blockMenu.replaceChildren(
			header,
			grid,
			document.createElement("hr"),
			...items,
			document.createElement("hr"),
			action(
				several ? `Delete ${count} blocks` : "Delete",
				mac ? "⌫" : "Del",
				() =>
					several
						? blocks.deleteSelected(context.editor!)
						: deleteUnit(context.editor!, unit),
				true,
			),
		);
		const box = handle.getBoundingClientRect();
		showPop(
			{ pop: blockMenu, owner: handle, kind: "menu" },
			{ left: box.left, top: box.bottom + 4 },
		);
		blockMenu.querySelector("button")?.focus();
	}
	// ---- Block selection: Esc, Shift+arrows, or a sweep in the margin ----
	let sweep: { y: number } | undefined;
	page.addEventListener("pointerdown", (event) => {
		if (!context.editor?.isEditable || event.button !== 0) return;
		const content = context.editor.view.dom.getBoundingClientRect();
		// A press beside the text, not on it, starts a sweep over whole blocks.
		if (
			event.clientX >= content.left ||
			gutter.contains(event.target as Node)
		) {
			if (context.editor.view.dom.contains(event.target as Node))
				clearBlockSelection(context.editor);
			return;
		}
		event.preventDefault();
		sweep = { y: event.clientY };
		const select = (y: number) => {
			const a = unitAtY(sweep!.y),
				b = unitAtY(y);
			if (!a || !b) return;
			setBlockSelection(context.editor!, {
				anchor: context.editor!.state.doc.resolve(a.unit.pos).index(0),
				head: context.editor!.state.doc.resolve(b.unit.pos).index(0),
			});
		};
		select(event.clientY);
		const move = (next: PointerEvent) => select(next.clientY);
		const up = () => {
			sweep = undefined;
			removeEventListener("pointermove", move);
			removeEventListener("pointerup", up);
		};
		addEventListener("pointermove", move);
		addEventListener("pointerup", up);
	});

	return { isDragging: () => !!drag };
}
