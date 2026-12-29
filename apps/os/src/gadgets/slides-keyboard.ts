import {
	hasSlideElementClipboard,
	slideElementShortcut,
} from "../lib/slide-element-actions";
import type { SlidesContext } from "./slides-context";
import { updateElementGeometry } from "./slides-engine";
import { groupShift } from "./slides-pointer";

/** Every keyboard shortcut of the editor, routed to the action it names. */
export function createSlidesKeyboard(ctx: SlidesContext, showFind: () => void) {
	const { state, root, presenter, button, editable } = ctx;
	const shortcuts = ctx.find("#shortcuts");

	const onKeyDown = (event: KeyboardEvent) => {
		const command = event.metaKey || event.ctrlKey;
		if (command && event.key.toLowerCase() === "s") {
			event.preventDefault();
			void ctx.flush(true);
			return;
		}
		if (!shortcuts.hidden) {
			if (event.key === "Escape" || (command && event.key === "/")) {
				event.preventDefault();
				ctx.showShortcuts(false);
			}
			return;
		}
		const target = event.target as HTMLElement;
		if (event.isComposing || event.getModifierState("AltGraph")) return;
		if (
			command &&
			event.shiftKey &&
			!event.altKey &&
			event.key.toLowerCase() === "h" &&
			presenter.hidden &&
			!target.closest("dialog")
		) {
			event.preventDefault();
			showFind();
			return;
		}
		if (
			target.closest(
				"input,textarea,select,summary,dialog,[contenteditable=true],[role=menu]",
			)
		)
			return;
		if (!presenter.hidden) {
			const last = (state.deck?.slides.length ?? 1) - 1;
			if (event.key === "Escape") button("exit").click();
			else if (
				["ArrowRight", "ArrowDown", "PageDown"].includes(event.key) ||
				(event.key === " " && !target.closest("button"))
			)
				ctx.step(1);
			else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(event.key))
				ctx.step(-1);
			else if (event.key === "Home") ctx.selectSlide(0);
			else if (event.key === "End") ctx.selectSlide(last);
			else return;
			event.preventDefault();
			ctx.wake();
			return;
		}
		if (command && event.key.toLowerCase() === "z") {
			event.preventDefault();
			// The agent's change is the newest one: undo takes that back first.
			if (!event.shiftKey && ctx.canUndoLanded()) ctx.undoLanded();
			else button(event.shiftKey ? "redo" : "undo").click();
			return;
		}
		if (command && event.key.toLowerCase() === "y") {
			event.preventDefault();
			button("redo").click();
			return;
		}
		if (command && !event.altKey && !event.shiftKey && ctx.canWrite()) {
			const key = event.key.toLowerCase();
			if (key === "m") {
				event.preventDefault();
				ctx.addSlide();
				ctx.stage.focus({ preventScroll: true });
				return;
			}
			if (key === "a" && ctx.stage.contains(target)) {
				event.preventDefault();
				state.selection = new Set(ctx.active()?.elements.map(({ id }) => id));
				ctx.render();
				return;
			}
		}
		if (
			command &&
			!event.altKey &&
			["=", "+", "-", "_", "0"].includes(event.key)
		) {
			event.preventDefault();
			if (event.key === "0") ctx.setZoom(undefined);
			else ctx.stepZoom(event.key === "=" || event.key === "+" ? 1 : -1);
			return;
		}
		if (command && event.altKey && event.code === "KeyM") {
			event.preventDefault();
			ctx.comment();
			return;
		}
		if (command && !event.altKey && event.key === "/") {
			event.preventDefault();
			ctx.showShortcuts(true);
			return;
		}
		if (command && !event.altKey && event.key === "\\") {
			event.preventDefault();
			ctx.toggleRail();
			return;
		}
		if (command && event.shiftKey && [".", ">", ",", "<"].includes(event.key)) {
			event.preventDefault();
			ctx.stepFontSize(event.key === "." || event.key === ">" ? 1 : -1);
			return;
		}
		if (!command && !event.altKey && event.key === "/" && ctx.canWrite()) {
			event.preventDefault();
			ctx.openInsert();
			return;
		}
		if (
			!command &&
			!event.altKey &&
			!event.shiftKey &&
			event.key.toLowerCase() === "e" &&
			editable
		) {
			event.preventDefault();
			ctx.setMode(!state.editMode);
			return;
		}
		if (
			!command &&
			!event.altKey &&
			!event.shiftKey &&
			event.key.toLowerCase() === "f" &&
			!target.closest("button")
		) {
			event.preventDefault();
			button("present").click();
			return;
		}
		const action = slideElementShortcut(event);
		if (action) {
			// Leave native paste available for pictures and spreadsheet cells.
			if (!ctx.canWrite() || action === "paste") return;
			if (!state.selection.size) return;
			event.preventDefault();
			ctx.elementAction(action);
			return;
		}
		if (event.key === "Escape") {
			if (state.croppingId) {
				state.croppingId = undefined;
				ctx.render();
			} else if (state.selection.size) {
				ctx.selectOnly();
				ctx.render();
			} else if (state.inspectorOpen) ctx.setInspector(false);
			return;
		}
		const chosen = ctx.selectedElements();
		if (
			event.key === "F2" &&
			chosen.length === 1 &&
			ctx.stage.contains(target)
		) {
			event.preventDefault();
			const [element] = chosen;
			if (element!.type === "table") ctx.editTable(element!.id);
			else ctx.beginText(element!.id);
			return;
		}
		if (!chosen.length) {
			// The slide list handles its own arrow keys.
			if (target.closest(".slides-rail") || command || event.altKey) return;
			const last = (state.deck?.slides.length ?? 1) - 1;
			if (["ArrowRight", "PageDown"].includes(event.key)) ctx.step(1);
			else if (event.key === " " && !target.closest("button")) ctx.step(1);
			else if (["ArrowLeft", "PageUp"].includes(event.key)) ctx.step(-1);
			else if (event.key === "Home") ctx.selectSlide(0);
			else if (event.key === "End") ctx.selectSlide(last);
			else return;
			event.preventDefault();
			return;
		}
		if (event.key === "Enter") {
			// Enter on a button presses that button.
			if (target.closest("button")) return;
			event.preventDefault();
			ctx.setInspector(true, true);
			return;
		}
		if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			ctx.elementAction("delete");
			return;
		}
		const delta = event.shiftKey ? 10 : 1;
		const [dx, dy] =
			{
				ArrowLeft: [-delta, 0],
				ArrowRight: [delta, 0],
				ArrowUp: [0, -delta],
				ArrowDown: [0, delta],
			}[event.key] ?? [];
		if (dx === undefined || dy === undefined) return;
		event.preventDefault();
		// The selection moves together; a run of nudges is one undo step and one save.
		const [shiftX, shiftY] = groupShift(chosen, dx, dy);
		ctx.mutate(
			() =>
				ctx.updateElements(
					chosen.map((element) =>
						updateElementGeometry(element, {
							x: element.x + shiftX,
							y: element.y + shiftY,
						}),
					),
				),
			`nudge:${chosen.map((element) => element.id).join(",")}`,
		);
	};
	root.addEventListener("keydown", onKeyDown);
	const onPaste = (event: ClipboardEvent) => {
		if (
			event.defaultPrevented ||
			!ctx.canWrite() ||
			!hasSlideElementClipboard() ||
			(event.target as HTMLElement).closest(
				"input,textarea,[contenteditable=true]",
			)
		)
			return;
		event.preventDefault();
		ctx.elementAction("paste");
	};
	root.addEventListener("paste", onPaste);

	return {
		dispose() {
			root.removeEventListener("keydown", onKeyDown);
			root.removeEventListener("paste", onPaste);
		},
	};
}
