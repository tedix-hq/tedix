import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	SLIDE_CONNECTOR_SIDES,
	slideConnectorSite,
} from "@tedix/api-contract/utils/presentation-style";
import { computeSnapTargets, applySnap } from "../lib/slide-snap";
import { updateElementGeometry } from "./slides-engine";
import { NO_TEXT, type Grip, type SlidesContext } from "./slides-context";
import {
	connectorTarget,
	groupBox,
	groupShift,
	marqueeBounds,
	moveArrowEnd,
	overlapsMarquee,
	resizeElement,
} from "./slides-pointer-geometry";

export { groupBox, groupShift };

/** Screen pixels the pointer travels before a press becomes a drag. */
const DRAG_SLOP = 3;

export function createSlidesPointer(ctx: SlidesContext) {
	const {
		state,
		stage,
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
		renderStage,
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
	function showConnectorSites(target: ReturnType<typeof connectorTarget>) {
		guides.replaceChildren();
		if (!target) return;
		for (const side of SLIDE_CONNECTOR_SIDES) {
			const site = document.createElement("div");
			const { x, y } = slideConnectorSite(target.shape, side);
			site.className = "slides-connector-site";
			site.classList.toggle("active", side === target.side);
			site.style.left = `${(x / 1200) * 100}%`;
			site.style.top = `${(y / 675) * 100}%`;
			guides.append(site);
		}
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
		const moving = (handle ? [element] : selectedElements()).map(
			(original) => ({
				original,
			}),
		);
		const image = state.croppingId === elementId && node.querySelector("img");
		if (
			state.croppingId === elementId &&
			(!image || !image.naturalWidth || image.dataset.linkedState)
		)
			return;
		state.pointer = {
			id: event.pointerId,
			x: event.clientX,
			y: event.clientY,
			box: stage.getBoundingClientRect(),
			handle,
			crop:
				image && image.naturalWidth && image.naturalHeight
					? {
							ratio: image.naturalWidth / image.naturalHeight,
							zoom: element.props?.cropZoom ?? 1,
						}
					: undefined,
			moving,
			moved: false,
			collapse,
			write,
			part: partAt(event),
		};
		if (handle) capture(event.pointerId);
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
		const bounds = marqueeBounds(x, y, dx, dy);
		const { left, top, right, bottom } = bounds;
		Object.assign(marquee.node.style, {
			left: `${(left / 1200) * 100}%`,
			top: `${(top / 675) * 100}%`,
			width: `${((right - left) / 1200) * 100}%`,
			height: `${((bottom - top) / 675) * 100}%`,
		});
		const next = new Set(marquee.base);
		for (const element of active()?.elements ?? [])
			if (overlapsMarquee(element, bounds)) next.add(element.id);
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
		const slide = active();
		if (!slide) return;
		const originals = moving.map((member) => member.original);
		let nexts: OsPresentationElement[];
		if (gesture.crop) {
			const original = originals[0]!;
			const { width, height } = original;
			const { ratio, zoom } = gesture.crop;
			const angle = ((original.style.rotation ?? 0) * Math.PI) / 180;
			const x = dx * Math.cos(angle) + dy * Math.sin(angle);
			const y = dy * Math.cos(angle) - dx * Math.sin(angle);
			const clamp = (value: number) => Math.min(1, Math.max(0, value));
			const focal = original.props?.focalPoint ?? { x: 0.5, y: 0.5 };
			const slackX = Math.max(width, height * ratio) * zoom - width;
			const slackY = Math.max(height, width / ratio) * zoom - height;
			const growX = handle?.includes("e")
				? x / width
				: handle?.includes("w")
					? -x / width
					: 0;
			const growY = handle?.includes("s")
				? y / height
				: handle?.includes("n")
					? -y / height
					: 0;
			nexts = [
				{
					...original,
					props: {
						...original.props,
						cropZoom: handle
							? Math.max(1, Math.min(5, zoom * (1 + growX + growY)))
							: zoom,
						focalPoint: handle
							? focal
							: {
									x: slackX > 0 ? clamp(focal.x - x / slackX) : focal.x,
									y: slackY > 0 ? clamp(focal.y - y / slackY) : focal.y,
								},
					},
				},
			];
		} else if (handle === "from" || handle === "to") {
			const point = {
				x: ((event.clientX - gesture.box.left) * 1200) / gesture.box.width,
				y: ((event.clientY - gesture.box.top) * 675) / gesture.box.height,
			};
			const target = event.altKey
				? undefined
				: connectorTarget(
						slide.elements,
						point,
						(8 * 1200) / gesture.box.width,
					);
			showConnectorSites(target);
			nexts = [moveArrowEnd(originals[0]!, handle, point, target)];
		} else if (handle)
			nexts = [resizeElement(originals[0]!, handle, dx, dy, event.shiftKey)];
		else {
			let [shiftX, shiftY] = groupShift(originals, dx, dy);
			if (event.altKey) showGuides();
			else {
				// The group snaps as one box, to everything that is not moving.
				gesture.targets ??= computeSnapTargets(
					slide.elements.filter((element) => !state.selection.has(element.id)),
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
		moving.forEach((member, index) => (member.next = nexts[index]));
		const changed = new Map(nexts.map((element) => [element.id, element]));
		renderStage(
			slide.elements.map((element) => changed.get(element.id) ?? element),
		);
	};
	const endPointer = (event: PointerEvent) => {
		const gesture = state.pointer;
		if (!gesture || event.pointerId !== gesture.id) return;
		if (
			event.type === "pointerup" &&
			gesture.moved &&
			(gesture.handle === "from" || gesture.handle === "to")
		)
			onPointerMove(event);
		state.pointer = undefined;
		showGuides();
		const moved = gesture.moving.flatMap((member) =>
			member.next ? [member.next] : [],
		);
		if (moved.length && event.type === "pointercancel") render();
		else if (moved.length) {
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
