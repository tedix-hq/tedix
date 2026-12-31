import type { Editor } from "./doc-engine";

/** The sizes to choose from, in points like in other word processors. */
export const TEXT_SIZES = [
	8, 9, 10, 11, 12, 14, 18, 24, 30, 36, 48, 60, 72, 96,
];
const round = (value: number) => Math.round(value * 10) / 10;
const points = (pixels: string) => round(Number.parseFloat(pixels) * 0.75);
const pixels = (size: number) => `${Math.round((size / 0.75) * 100) / 100}px`;

/** The size a line's own style gives its text. */
function lineSize(editor: Editor, start: number) {
	const { node } = editor.view.domAtPos(start);
	const line = node instanceof HTMLElement ? node : node.parentElement;
	return line ? points(getComputedStyle(line).fontSize) : Number.NaN;
}

/** The size of the chosen text; undefined where it has several. */
export function textSize(editor: Editor): number | undefined {
	const { doc, selection } = editor.state;
	const own = (size: unknown, start: number) =>
		typeof size === "string" ? points(size) : lineSize(editor, start);
	const { $from, empty, from, to } = selection;
	const at = () =>
		own(editor.getAttributes("textStyle").fontSize, $from.start());
	if (empty) return at();
	const sizes = new Set<number>();
	doc.nodesBetween(from, to, (node, pos) => {
		// Two sizes are enough to know.
		if (sizes.size > 1) return false;
		if (!node.isText) return;
		sizes.add(
			own(
				node.marks.find(({ type }) => type.name === "textStyle")?.attrs
					.fontSize,
				doc.resolve(pos).start(),
			),
		);
	});
	return sizes.size > 1 ? undefined : ([...sizes][0] ?? at());
}

/** Text that gets the size its line has anyway just follows the line again. */
export function setTextSize(editor: Editor, size: number) {
	const { doc, selection } = editor.state;
	const { empty, from, to, $from } = selection;
	const chain = editor.chain().focus();
	if (empty) {
		if (lineSize(editor, $from.start()) === size) chain.unsetFontSize().run();
		else chain.setFontSize(pixels(size)).run();
		return;
	}
	const { textStyle } = editor.schema.marks;
	chain
		.command(({ tr }) => {
			doc.nodesBetween(from, to, (node, pos) => {
				if (!node.isText) return;
				const [a, b] = [Math.max(from, pos), Math.min(to, pos + node.nodeSize)];
				const attrs = {
					...node.marks.find(({ type }) => type === textStyle)?.attrs,
					fontSize:
						lineSize(editor, doc.resolve(pos).start()) === size
							? null
							: pixels(size),
				};
				if (Object.values(attrs).some(Boolean))
					tr.addMark(a, b, textStyle!.create(attrs));
				else tr.removeMark(a, b, textStyle);
			});
			return true;
		})
		.run();
}

/** One size up or down the list. */
export function stepTextSize(editor: Editor, by: 1 | -1) {
	const now = textSize(editor);
	if (!now) return;
	const next =
		by > 0
			? TEXT_SIZES.find((size) => size > now)
			: TEXT_SIZES.findLast((size) => size < now);
	if (next) setTextSize(editor, next);
}

/** Back to how the line's style looks. A link stays, and so do suggestions. */
export function clearFormatting(editor: Editor) {
	const { selection } = editor.state;
	const chain = editor.chain().focus();
	for (const mark of Object.values(editor.schema.marks))
		if (!/^(link|suggest\w*)$/.test(mark.name))
			if (selection.empty) chain.unsetMark(mark.name);
			else
				chain.command(({ tr }) => {
					for (const { $from, $to } of selection.ranges)
						tr.removeMark($from.pos, $to.pos, mark);
					return true;
				});
	chain.run();
}

export function textSizeField(getEditor: () => Editor | undefined) {
	const field = document.createElement("select");
	field.className = "doc-size";
	field.title = germanCopy("Font size", "Schriftgröße");
	field.setAttribute("aria-label", field.title);
	const fill = (extra?: number) => {
		const sizes = TEXT_SIZES.includes(extra ?? 12)
			? TEXT_SIZES
			: [...TEXT_SIZES, extra!].sort((a, b) => a - b);
		field.replaceChildren(
			...sizes.map((size) => {
				const option = document.createElement("option");
				option.value = option.textContent = String(size);
				return option;
			}),
		);
	};
	fill();
	field.onchange = () => {
		const editor = getEditor();
		if (editor && field.value) setTextSize(editor, Number(field.value));
	};
	return {
		field,
		show(editor: Editor, on: boolean) {
			field.disabled = !on || editor.isActive("codeBlock");
			const size = textSize(editor);
			const value = size ? String(size) : "";
			if (field.value === value) return;
			if (size) fill(size);
			if (size) field.value = value;
			else field.selectedIndex = -1;
		},
	};
}
import { germanCopy } from "@/shared/os-copy-de";
