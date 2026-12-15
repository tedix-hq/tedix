import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	slideArrowEndpoints,
	slideElementBox,
} from "@tedix/api-contract/utils/presentation-style";
import { computeSnapTargets, applySnap } from "../lib/slide-snap";
import {
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "@tedix/api-contract/utils/os-output-limits";
import { updateElementGeometry } from "./slides-engine";
import {
	NO_TEXT,
	type Grip,
	type Handle,
	type SlidesContext,
} from "./slides-context";

/** Screen pixels the pointer travels before a press becomes a drag. */
const DRAG_SLOP = 3;
const MIN_WIDTH = 40;
const MIN_HEIGHT = 24;

/** How far a group may move so that every member stays on the slide. */
export function groupShift(
	elements: readonly OsPresentationElement[],
	dx: number,
	dy: number,
) {
	const xs = elements.map((element) => element.x),
		ys = elements.map((element) => element.y);
	return [
		Math.max(
			OS_SLIDE_MIN_X - Math.min(...xs),
			Math.min(OS_SLIDE_MAX_X - Math.max(...xs), dx),
		),
		Math.max(
			OS_SLIDE_MIN_Y - Math.min(...ys),
			Math.min(OS_SLIDE_MAX_Y - Math.max(...ys), dy),
		),
	] as const;
}
/** The box around every element, for snapping a group as one. */
export function groupBox(elements: readonly OsPresentationElement[]) {
	const x = Math.min(...elements.map((element) => element.x)),
		y = Math.min(...elements.map((element) => element.y));
	return {
		x,
		y,
		width:
			Math.max(...elements.map((element) => element.x + element.width)) - x,
		height:
			Math.max(...elements.map((element) => element.y + element.height)) - y,
	};
}

export function createSlidesPointer(ctx: SlidesContext) {
	const {
		state,
		stage,
		context,
		linked,
		editable,
		guides,
		selbar,
		stageNodes,
		active,
		selectedElements,
		selectOnly,
		toggleSelected,
		adding,
		canWrite,
		commitText,
		render,
		partAt,
		beginText,
		cssBox,
		addHandles,
		remember,
		updateElements,
		changed,
		scheduleSave,
		refreshExternal,
	} = ctx;
	function showGuides(vertical: number[] = [], horizontal: number[] = []) {
		guides.replaceChildren(
			...vertical.map((x) => {
				const line = document.createElement("div");
				line.className = "slides-guide v";
				line.style.left = `${(x / 1200) * 100}%`;
				return line;
			}),
			...horizontal.map((y) => {
				const line = document.createElement("div");
				line.className = "slides-guide h";
				line.style.top = `${(y / 675) * 100}%`;
				return line;
			}),
		);
	}
	/** Keep receiving the pointer when it leaves the slide mid-gesture. */
	function capture(pointerId: number) {
		try {
			stage.setPointerCapture?.(pointerId);
		} catch {
			// The pointer is already gone; the gesture ends on its own.
		}
	}
	function beginPointer(
		event: PointerEvent,
		elementId: string,
		handle: Grip | null,
	) {
		if (event.button !== 0 || (state.editing && state.editingId === elementId))
			return;
		// In view mode a click on the slide selects nothing.
		if (editable && !state.editMode) return;
		commitText();
		event.preventDefault();
		event.stopPropagation();
		const element = active()?.elements.find((row) => row.id === elementId),
			node = stageNodes.get(elementId)?.node;
		if (!element || !node) return;
		let collapse: string | undefined;
		const write =
			!handle &&
			!adding(event) &&
			state.selection.size === 1 &&
			state.selection.has(elementId) &&
			!NO_TEXT.includes(element.type)
				? elementId
				: undefined;
		if (!handle && adding(event)) {
			toggleSelected(elementId);
			render();
		} else if (!state.selection.has(elementId)) {
			selectOnly(elementId);
			render();
		} else if (!handle && state.selection.size > 1) collapse = elementId;
		stage.focus({ preventScroll: true });
		// Taking an element out of the selection leaves nothing to drag.
		if (!state.selection.has(elementId)) return;
		if (!canWrite()) {
			if (collapse) {
				selectOnly(collapse);
				render();
			}
			return;
		}
		const moving = handle
			? [{ node, original: element }]
			: selectedElements().flatMap((original) => {
					const member = stageNodes.get(original.id)?.node;
					return member ? [{ node: member, original }] : [];
				});
		state.pointer = {
			id: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			box: stage.getBoundingClientRect(),
			handle,
			moving,
			moved: false,
			collapse,
			write,
			part: partAt(event),
		};
		if (handle) capture(event.pointerId);
	}
	function resized(
		original: OsPresentationElement,
		handle: Handle,
		dx: number,
		dy: number,
		keepShape: boolean,
	) {
		// An element that is already thinner than the minimum may stay that thin.
		const minWidth = Math.min(MIN_WIDTH, original.width),
			minHeight = Math.min(MIN_HEIGHT, original.height);
		const right = original.x + original.width,
			bottom = original.y + original.height;
		let { x, y, width, height } = original;
		if (handle.includes("e")) width = Math.max(minWidth, width + dx);
		if (handle.includes("w")) {
			width = Math.max(minWidth, Math.min(right, width - dx));
			x = right - width;
		}
		if (handle.includes("s")) height = Math.max(minHeight, height + dy);
		if (handle.includes("n")) {
			height = Math.max(minHeight, Math.min(bottom, height - dy));
			y = bottom - height;
		}
		if (keepShape && handle.length === 2) {
			height = Math.max(minHeight, (width * original.height) / original.width);
			if (handle.includes("n")) y = bottom - height;
		}
		const sized = updateElementGeometry(original, { x, y, width, height });
		// Dragging the top or bottom edge gives text a fixed height.
		return original.props?.autoHeight && /[ns]/.test(handle)
			? { ...sized, props: { ...sized.props, autoHeight: undefined } }
			: sized;
	}
	/** Drag one end of an arrow; its box follows both ends. */
	function movedEnd(
		original: OsPresentationElement,
		end: "from" | "to",
		dx: number,
		dy: number,
	) {
		const ends = slideArrowEndpoints(original);
		const point = {
			x: Math.round(
				Math.max(OS_SLIDE_MIN_X, Math.min(OS_SLIDE_MAX_X, ends[end].x + dx)),
			),
			y: Math.round(
				Math.max(OS_SLIDE_MIN_Y, Math.min(OS_SLIDE_MAX_Y, ends[end].y + dy)),
			),
		};
		return slideElementBox({
			...original,
			props: { ...original.props, ...ends, [end]: point },
		});
	}
	/** Select every element the selection box touches, plus what was selected before. */
	function drawMarquee(
		gesture: NonNullable<typeof state.pointer>,
		marquee: NonNullable<NonNullable<typeof state.pointer>["marquee"]>,
		dx: number,
		dy: number,
	) {
		const x = ((gesture.x - gesture.box.left) * 1200) / gesture.box.width,
			y = ((gesture.y - gesture.box.top) * 675) / gesture.box.height;
		const left = Math.min(x, x + dx),
			top = Math.min(y, y + dy),
			right = Math.max(x, x + dx),
			bottom = Math.max(y, y + dy);
		Object.assign(marquee.node.style, {
			left: `${(left / 1200) * 100}%`,
			top: `${(top / 675) * 100}%`,
			width: `${((right - left) / 1200) * 100}%`,
			height: `${((bottom - top) / 675) * 100}%`,
		});
		const next = new Set(marquee.base);
		for (const element of active()?.elements ?? [])
			if (
				element.x < right &&
				element.x + element.width > left &&
				element.y < bottom &&
				element.y + element.height > top
			)
				next.add(element.id);
		if (
			next.size !== state.selection.size ||
			[...next].some((id) => !state.selection.has(id))
		) {
			state.selection = next;
			render();
		}
	}
	const onPointerMove = (event: PointerEvent) => {
		const gesture = state.pointer;
		if (!gesture || event.pointerId !== gesture.id || !gesture.box.width)
			return;
		const moveX = event.clientX - gesture.x,
			moveY = event.clientY - gesture.y;
		if (!gesture.moved && Math.hypot(moveX, moveY) < DRAG_SLOP) return;
		const dx = (moveX * 1200) / gesture.box.width,
			dy = (moveY * 675) / gesture.box.height;
		if (!gesture.moved) capture(event.pointerId);
		gesture.moved = true;
		selbar.hidden = true;
		if (gesture.marquee) return drawMarquee(gesture, gesture.marquee, dx, dy);
		const { handle, moving } = gesture;
		const originals = moving.map((member) => member.original);
		let nexts: OsPresentationElement[];
		if (handle === "from" || handle === "to")
			nexts = [movedEnd(originals[0]!, handle, dx, dy)];
		else if (handle)
			nexts = [resized(originals[0]!, handle, dx, dy, event.shiftKey)];
		else {
			let [shiftX, shiftY] = groupShift(originals, dx, dy);
			if (event.altKey) showGuides();
			else {
				// The group snaps as one box, to everything that is not moving.
				gesture.targets ??= computeSnapTargets(
					active()!.elements.filter(
						(element) => !state.selection.has(element.id),
					),
					1200,
					675,
				);
				const box = groupBox(originals),
					snapped = applySnap(
						{ ...box, x: box.x + shiftX, y: box.y + shiftY },
						gesture.targets,
					);
				[shiftX, shiftY] = groupShift(
					originals,
					snapped.x - box.x,
					snapped.y - box.y,
				);
				showGuides(snapped.guidesV, snapped.guidesH);
			}
			nexts = originals.map((original) =>
				updateElementGeometry(original, {
					x: original.x + shiftX,
					y: original.y + shiftY,
				}),
			);
		}
		// Only the moving nodes are touched until the gesture ends.
		moving.forEach((member, index) => {
			const next = nexts[index]!;
			member.next = next;
			cssBox(member.node, next);
			if (next.props !== member.original.props) {
				linked.element(member.node, next, context.appearance);
				if (state.selection.size === 1) addHandles(member.node, next);
			}
		});
	};
	const endPointer = (event: PointerEvent) => {
		const gesture = state.pointer;
		if (!gesture || event.pointerId !== gesture.id) return;
		state.pointer = undefined;
		showGuides();
		const moved = gesture.moving.flatMap((member) =>
			member.next ? [member.next] : [],
		);
		if (moved.length && event.type === "pointercancel") {
			for (const member of gesture.moving) {
				const entry = stageNodes.get(member.original.id);
				if (entry) entry.element = undefined;
			}
			render();
		} else if (moved.length) {
			// The whole gesture is one undo step, one draft and one save.
			remember();
			state.group = "";
			updateElements(moved);
			changed();
			render();
		} else if (gesture.collapse && event.type !== "pointercancel") {
			selectOnly(gesture.collapse);
			render();
		} else if (gesture.write && event.type === "pointerup")
			beginText(gesture.write, gesture.part);
		// A save that waited for this gesture goes out now.
		scheduleSave();
		refreshExternal();
	};
	stage.addEventListener("pointermove", onPointerMove);
	stage.addEventListener("pointerup", endPointer);
	stage.addEventListener("pointercancel", endPointer);
	stage.onpointerdown = (event) => {
		if (
			event.target === stage ||
			(event.target as HTMLElement).classList.contains("slides-background") ||
			(event.target as HTMLElement).classList.contains("slides-empty")
		) {
			commitText();
			if (!adding(event) && state.selection.size) {
				selectOnly();
				render();
			}
			if (event.button !== 0 || !active() || state.pointer) return;
			// Dragging over the empty slide draws a selection box.
			event.preventDefault();
			stage.focus({ preventScroll: true });
			const node = document.createElement("div");
			node.className = "slides-marquee";
			guides.append(node);
			state.pointer = {
				id: event.pointerId,
				x: event.clientX,
				y: event.clientY,
				box: stage.getBoundingClientRect(),
				handle: null,
				moving: [],
				moved: false,
				marquee: { node, base: new Set(state.selection) },
			};
			capture(event.pointerId);
		}
	};
	return {
		beginPointer,
		disconnectPointer() {
			stage.removeEventListener("pointermove", onPointerMove);
			stage.removeEventListener("pointerup", endPointer);
			stage.removeEventListener("pointercancel", endPointer);
		},
	};
}
