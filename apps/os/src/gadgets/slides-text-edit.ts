import { slideBulletLine } from "@tedix/api-contract/utils/presentation-style";
import type { CardPart, SlidesContext } from "./slides-context";
import { NO_TEXT } from "./slides-context";

/** Points one bullet list holds, as the editor adds them. */
const MAX_BULLETS = 6;

function changeBulletIndent(input: HTMLTextAreaElement, outdent: boolean) {
	const { value, selectionStart, selectionEnd } = input;
	const from = value.slice(0, selectionStart).lastIndexOf("\n") + 1;
	const newline = value.indexOf(
		"\n",
		Math.max(selectionStart, selectionEnd - 1),
	);
	const to = newline < 0 ? value.length : newline;
	const previous = value.slice(from, to);
	const next = previous
		.split("\n")
		.map((line) => {
			if (outdent) return line.replace(/^\t/, "");
			return slideBulletLine(line).level < 8 ? `\t${line}` : line;
		})
		.join("\n");
	if (next === previous) return;
	input.setRangeText(next, from, to, "select");
	if (selectionStart === selectionEnd) {
		const caret = Math.max(
			from,
			selectionStart + next.length - previous.length,
		);
		input.setSelectionRange(caret, caret);
	}
	input.dispatchEvent(new Event("input", { bubbles: true }));
}

/** Writing directly on the slide: double-click or F2 opens a text editor on the element. */
export function createSlidesTextEdit(ctx: SlidesContext) {
	const { state, stage, stageNodes, message } = ctx;

	/** The card or box part (eyebrow, title, body) under a pointer event. */
	function partAt(event: Event): CardPart | undefined {
		const part = (event.target as HTMLElement | null)?.closest?.<HTMLElement>(
			"[data-slide-part]",
		)?.dataset.slidePart;
		return part === "eyebrow" || part === "title" || part === "body"
			? part
			: undefined;
	}
	function beginText(elementId: string, part?: CardPart) {
		const element = ctx.active()?.elements.find((row) => row.id === elementId);
		if (!element || !ctx.canWrite() || NO_TEXT.includes(element.type)) return;
		if (state.editingId === elementId) return;
		commitText();
		ctx.selectOnly(elementId);
		state.editingId = elementId;
		ctx.render();
		const entry = stageNodes.get(elementId)!;
		const input = document.createElement("textarea");
		input.className = "slides-inline-editor";
		input.setAttribute("aria-label", "Edit canvas text");
		input.placeholder = "Type here";
		// A card or box is written part by part: the one clicked, else its
		// title, which shows the element's text when it has no title of its own.
		const container = element.type === "card" || element.type === "box";
		const key: CardPart | "text" = !container
			? "text"
			: part && part !== "title"
				? part
				: element.props?.title !== undefined
					? "title"
					: "text";
		input.value = (key === "text" ? element.text : element.props?.[key]) ?? "";
		// The editor takes the look of the part it replaces.
		const shown = entry.node.querySelector<HTMLElement>(
			`[data-slide-part="${part ?? "title"}"]`,
		);
		if (container && shown) {
			const look = getComputedStyle(shown);
			for (const name of [
				"font-size",
				"font-weight",
				"line-height",
				"color",
				"text-transform",
			])
				input.style.setProperty(name, look.getPropertyValue(name), "important");
		}
		entry.node.replaceChildren(input);
		entry.element = undefined;
		state.editing = input;
		state.editingField = key;
		input.focus();
		input.select();
		let remembered = false;
		input.onpointerdown = (event) => event.stopPropagation();
		input.ondblclick = (event) => event.stopPropagation();
		// Auto-height text grows with what is typed.
		const grow = () => {
			if (!element.props?.autoHeight) return;
			input.style.overflowY = "hidden";
			input.style.height = "auto";
			input.style.height = `${input.scrollHeight}px`;
		};
		input.addEventListener("input", grow);
		// Someone else's text just joined this one.
		input.addEventListener("slides-merged", grow);
		grow();
		input.oninput = () => {
			const current = ctx
				.active()
				?.elements.find((row) => row.id === elementId);
			if (!current) return;
			if (!remembered) {
				ctx.remember();
				state.group = "";
				remembered = true;
			}
			ctx.updateElement(
				key === "text"
					? { ...current, text: input.value }
					: { ...current, props: { ...current.props, [key]: input.value } },
			);
			ctx.changed(true);
			ctx.controls();
		};
		input.onblur = () => {
			if (state.editing !== input) return;
			state.editing = undefined;
			state.editingId = undefined;
			ctx.render();
			ctx.refreshExternal();
		};
		input.onkeydown = (event) => {
			event.stopPropagation();
			const command = event.metaKey || event.ctrlKey;
			if (command && event.key.toLowerCase() === "s") {
				event.preventDefault();
				void ctx.flush(true);
			} else if (
				element.type === "bullet" &&
				event.key === "Tab" &&
				!command &&
				!event.altKey &&
				!event.isComposing
			) {
				event.preventDefault();
				changeBulletIndent(input, event.shiftKey);
			} else if (
				element.type === "bullet" &&
				event.key === "Enter" &&
				!command &&
				!event.shiftKey &&
				!event.isComposing &&
				input.value.split("\n").filter((line) => line.trim()).length >=
					MAX_BULLETS
			) {
				// A list stays short enough to read from across the room.
				event.preventDefault();
				message(`A list holds up to ${MAX_BULLETS} points.`, false, 3000);
			} else if (
				event.key === "Escape" ||
				(event.key === "Enter" &&
					!event.isComposing &&
					// Enter finishes a line of text; in a bullet list it starts the
					// next point, and Shift+Enter always adds a line.
					(command || (!event.shiftKey && element.type !== "bullet")))
			) {
				event.preventDefault();
				input.blur();
				stage.focus({ preventScroll: true });
			}
		};
	}
	function commitText() {
		const input = state.editing;
		if (!input) return;
		input.blur();
		// A detached editor never reports its blur.
		if (state.editing === input) input.onblur?.(new FocusEvent("blur"));
	}

	return { partAt, beginText, commitText };
}
