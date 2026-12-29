import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	isSlideConnectorShape,
	SLIDE_CONNECTOR_SIDES,
	slideArrowEndpoints,
	slideConnectorSite,
	slideElementBox,
	slideShapeCenter,
	slideShapePoint,
} from "@tedix/api-contract/utils/presentation-style";
import type { Handle } from "./slides-context";
import { updateElementGeometry } from "./slides-engine";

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

export function resizeElement(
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
export function moveArrowEnd(
	original: OsPresentationElement,
	end: "from" | "to",
	point: { x: number; y: number },
	target: ReturnType<typeof connectorTarget>,
) {
	const ends = slideArrowEndpoints(original);
	if (
		original.style.rotation &&
		!original.props?.fromAttachment &&
		!original.props?.toAttachment
	) {
		const box = slideElementBox(original);
		ends.from = slideShapePoint(box, ends.from);
		ends.to = slideShapePoint(box, ends.to);
	}
	const position = target
		? slideConnectorSite(target.shape, target.side)
		: point;
	const fit = ({ x, y }: typeof point) => ({
		x: Math.max(OS_SLIDE_MIN_X, Math.min(OS_SLIDE_MAX_X, Math.round(x))),
		y: Math.max(OS_SLIDE_MIN_Y, Math.min(OS_SLIDE_MAX_Y, Math.round(y))),
	});
	const next = slideElementBox({
		...original,
		style: original.style.rotation
			? { ...original.style, rotation: undefined }
			: original.style,
		props: {
			...original.props,
			from: fit(ends.from),
			to: fit(ends.to),
			[end]: fit(position),
			[`${end}Attachment`]: target
				? { shapeId: target.shape.id, side: target.side }
				: undefined,
		},
	});
	return updateElementGeometry(next, {});
}

/** Hit the frontmost shape under the pointer (or within a small screen margin). */
export function connectorTarget(
	elements: readonly OsPresentationElement[],
	point: { x: number; y: number },
	margin: number,
) {
	for (let index = elements.length - 1; index >= 0; index--) {
		const shape = elements[index]!;
		if (!isSlideConnectorShape(shape)) continue;
		const local = slideShapePoint(shape, point, true);
		const center = slideShapeCenter(shape);
		const dx = local.x - center.x;
		const dy = local.y - center.y;
		const halfWidth = shape.width / 2;
		const halfHeight = shape.height / 2;
		const ellipse = shape.props?.kind === "ellipse";
		if (
			ellipse
				? Math.hypot(dx / (halfWidth + margin), dy / (halfHeight + margin)) > 1
				: Math.abs(dx) > halfWidth + margin ||
					Math.abs(dy) > halfHeight + margin
		)
			continue;
		const distance = (side: (typeof SLIDE_CONNECTOR_SIDES)[number]) => {
			const vertical = side === "left" || side === "right";
			const along = vertical ? dy : dx;
			const across = vertical ? dx : dy;
			const extent = vertical ? halfWidth : halfHeight;
			const sign = side === "left" || side === "top" ? -1 : 1;
			const overhang = Math.max(
				0,
				Math.abs(along) - (vertical ? halfHeight : halfWidth),
			);
			return Math.hypot(across - sign * extent, ellipse ? along : overhang);
		};
		const side = SLIDE_CONNECTOR_SIDES.reduce((nearest, candidate) =>
			distance(candidate) < distance(nearest) ? candidate : nearest,
		);
		return { shape, side };
	}
}

export function marqueeBounds(x: number, y: number, dx: number, dy: number) {
	return {
		left: Math.min(x, x + dx),
		top: Math.min(y, y + dy),
		right: Math.max(x, x + dx),
		bottom: Math.max(y, y + dy),
	};
}

export function overlapsMarquee(
	element: OsPresentationElement,
	{ left, top, right, bottom }: ReturnType<typeof marqueeBounds>,
) {
	return (
		element.x < right &&
		element.x + element.width > left &&
		element.y < bottom &&
		element.y + element.height > top
	);
}
