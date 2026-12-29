import {
	presentationSlideTextLength,
	type OsPresentationCanvasSlide,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
	OS_SLIDE_TABLE_MAX_CELL_CHARS,
	OS_SLIDE_TABLE_MAX_COLUMNS,
	OS_SLIDE_TABLE_MAX_ROWS,
} from "@tedix/api-contract/utils/os-output-limits";
import { SLIDE_TABLE_STYLE } from "@tedix/api-contract/utils/presentation-style";
import { parseClipboardTable } from "../lib/sheet-grid";
import type { SlidesContext } from "./slides-context";
import { newSlideElement } from "./slides-engine";

export function sheetTableElement(
	ctx: SlidesContext,
	slide: OsPresentationCanvasSlide,
	rows: string[][],
) {
	const columns = rows[0]!.length;
	const element = newSlideElement("table", ctx.sameType(slide, "table"));
	element.width = Math.min(1056, columns * 200);
	const { fontSize, paddingX, paddingY } = SLIDE_TABLE_STYLE;
	const charsPerLine =
		(element.width / columns - 2 * paddingX) / (fontSize * 0.55);
	const lines = Math.max(
		...rows
			.flat()
			.map((cell) =>
				cell
					.split("\n")
					.reduce(
						(count, line) =>
							count + Math.max(1, Math.ceil(line.length / charsPerLine)),
						0,
					),
			),
	);
	element.height = Math.min(
		560,
		rows.length * Math.max(36, lines * 22 + 2 * paddingY + 2),
	);
	element.x = Math.min(element.x, 1200 - 72 - element.width);
	element.y = Math.min(element.y, 675 - 35 - element.height);
	element.props = { rows };
	return element;
}

export function createSlidesTables(ctx: SlidesContext) {
	const dialog = ctx.find<HTMLDialogElement>("#slide-table");
	const sourceLabel = ctx.find("#slide-table-source-label");
	const source = ctx.find<HTMLTextAreaElement>("#slide-table-source");
	const grid = ctx.find("#slide-table-cells");
	const title = ctx.find("#slide-table-title");
	const error = ctx.find("#slide-table-error");
	const save = ctx.button("save-table");
	let apply: () => boolean;
	let returnFocus: HTMLElement;

	function open(label: string, focus: HTMLElement, submit: () => boolean) {
		ctx.commitText();
		title.textContent = save.textContent = label;
		error.textContent = "";
		returnFocus = document.activeElement as HTMLElement;
		apply = submit;
		dialog.showModal();
		focus.focus();
	}
	dialog.onclose = () => {
		if (dialog.open) return;
		grid.replaceChildren();
		(returnFocus?.isConnected && !returnFocus.closest("[hidden]")
			? returnFocus
			: ctx.stage
		).focus({ preventScroll: true });
	};
	dialog.onkeydown = (event) => event.stopPropagation();
	ctx.button("cancel-table").onclick = () => dialog.close();
	dialog.querySelector("form")!.onsubmit = (event) => {
		event.preventDefault();
		if (apply()) dialog.close();
	};

	function fail(message: string) {
		error.textContent = message;
		return false;
	}

	function insertTable(value = "") {
		const slide = ctx.active();
		if (!ctx.canWrite() || !slide || dialog.open) return;
		sourceLabel.hidden = false;
		grid.hidden = true;
		source.value = value;
		open("Insert table", source, () => {
			const current = ctx.active();
			if (!ctx.canWrite() || current?.id !== slide.id)
				return fail("This slide is no longer editable.");
			if (current.elements.length >= OS_SLIDE_MAX_ELEMENTS)
				return fail("This slide has no room for another element.");
			if (!source.value) return fail("Paste a range first.");
			if (source.value.length > OS_SLIDE_MAX_TEXT_CHARS)
				return fail("The pasted range has too much text.");

			const parsed = parseClipboardTable(source.value);
			const columns = parsed.reduce(
				(width, row) => Math.max(width, row.length),
				0,
			);
			if (
				!columns ||
				parsed.length > OS_SLIDE_TABLE_MAX_ROWS ||
				columns > OS_SLIDE_TABLE_MAX_COLUMNS
			)
				return fail(
					`A table can have up to ${OS_SLIDE_TABLE_MAX_ROWS} rows and ${OS_SLIDE_TABLE_MAX_COLUMNS} columns.`,
				);
			if (
				parsed.some((row) =>
					row.some((cell) => cell.length > OS_SLIDE_TABLE_MAX_CELL_CHARS),
				)
			)
				return fail(
					`Each cell can hold up to ${OS_SLIDE_TABLE_MAX_CELL_CHARS} characters.`,
				);
			const rows = parsed.map((row) =>
				Array.from({ length: columns }, (_, column) => row[column] ?? ""),
			);
			const element = sheetTableElement(ctx, current, rows);
			if (
				presentationSlideTextLength(current) +
					presentationSlideTextLength({ elements: [element] }) >
				OS_SLIDE_MAX_TEXT_CHARS
			)
				return fail("This slide cannot hold more text.");
			ctx.addElement(element);
			return true;
		});
		if (value) dialog.querySelector("form")!.requestSubmit();
	}
	ctx.button("insert-table").onclick = () => insertTable();

	const onPaste = (event: ClipboardEvent) => {
		if (
			event.defaultPrevented ||
			!ctx.canWrite() ||
			!ctx.stage.contains(event.target as Node) ||
			(event.target as HTMLElement).closest(
				"input,textarea,[contenteditable=true]",
			)
		)
			return;
		const data = event.clipboardData;
		if (!data) return;
		let value = data.getData("text/plain");
		const html = data.getData("text/html");
		if (html.length <= OS_SLIDE_MAX_TEXT_CHARS && /<table[\s>]/i.test(html)) {
			const template = document.createElement("template");
			template.innerHTML = html;
			const table = template.content.querySelector("table");
			if (!table?.rows.length) return;
			// Excel supplies HTML even for a single cell. Use TSV when present,
			// otherwise take plain cell text and ignore all embedded markup.
			if (!value)
				value = Array.from(table.rows, (row) =>
					Array.from(
						row.cells,
						(cell) => `"${(cell.textContent ?? "").replace(/"/g, '""')}"`,
					).join("\t"),
				).join("\n");
		} else if (data.files.length || !value.includes("\t")) return;
		event.preventDefault();
		insertTable(value);
	};
	ctx.root.addEventListener("paste", onPaste);

	function editTable(id: string, focusCell = "0,0") {
		const slide = ctx.active();
		const original = slide?.elements.find((element) => element.id === id)?.props
			?.rows;
		if (!ctx.canWrite() || !slide || !original || dialog.open) return;
		sourceLabel.hidden = true;
		grid.hidden = false;
		grid.style.gridTemplateColumns = `repeat(${original[0]!.length}, minmax(110px, 1fr))`;
		const inputs = original.map((row, rowIndex) =>
			row.map((cell, columnIndex) => {
				const input = document.createElement("textarea");
				input.rows = 2;
				input.maxLength = OS_SLIDE_TABLE_MAX_CELL_CHARS;
				input.value = cell;
				input.dataset.cell = `${rowIndex},${columnIndex}`;
				input.setAttribute(
					"aria-label",
					`Row ${rowIndex + 1}, column ${columnIndex + 1}`,
				);
				return input;
			}),
		);
		grid.replaceChildren(...inputs.flat());
		const focus =
			inputs.flat().find((input) => input.dataset.cell === focusCell) ??
			inputs[0]![0]!;
		open("Edit table", focus, () => {
			const current = ctx.active();
			const element = current?.elements.find(
				(candidate) => candidate.id === id,
			);
			const saved = element?.props?.rows;
			if (
				!ctx.canWrite() ||
				current?.id !== slide.id ||
				!element ||
				!saved ||
				saved.length !== original.length ||
				saved[0]?.length !== original[0]?.length
			)
				return fail(
					"The table changed. Close this dialog and reopen it to edit the current table.",
				);
			let changed = false;
			const rows = saved.map((row, r) =>
				row.map((cell, c) => {
					const value = inputs[r]![c]!.value;
					if (value === original[r]![c] || value === cell) return cell;
					changed = true;
					return value;
				}),
			);
			if (!changed) return true;
			const next = { ...element, props: { ...element.props, rows } };
			if (
				presentationSlideTextLength(current) -
					presentationSlideTextLength({ elements: [element] }) +
					presentationSlideTextLength({ elements: [next] }) >
				OS_SLIDE_MAX_TEXT_CHARS
			)
				return fail("This slide cannot hold more text.");
			ctx.mutate(() => ctx.updateElement(next));
			return true;
		});
	}

	return {
		editTable,
		dispose: () => ctx.root.removeEventListener("paste", onPaste),
	};
}
