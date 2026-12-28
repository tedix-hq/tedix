type Size = { width: number; height: number };
export type PlayerBox = Size & { left: number; top: number };
export type PlayerDrag = {
	origin: PlayerBox;
	corner: "northwest" | "southwest" | "northeast" | "southeast" | null;
	id: number;
	x: number;
	y: number;
};

const margin = 12;
const toolbar = 36;
const ratio = 16 / 9;

function fit(width: number, room: Size): Size {
	const available = Math.max(0, room.height - toolbar);
	const w = Math.min(
		Math.max(240, width),
		Math.max(0, room.width),
		Math.max(200, available * ratio),
	);
	return { width: w, height: toolbar + Math.min(available, w / ratio) };
}

export function playerFrame(
	area: Size,
	preference: PlayerBox | null,
	/** Without a preference it starts in the top corner, not the bottom one. */
	startAtTop = false,
): PlayerBox {
	const size = fit(preference?.width ?? 320, {
		width: area.width - margin * 2,
		height: area.height - margin * 2,
	});
	const right = area.width - margin - size.width;
	const bottom = area.height - margin - size.height;
	return {
		...size,
		left: Math.max(margin, Math.min(right, preference?.left ?? right)),
		top: Math.max(
			margin,
			Math.min(bottom, preference?.top ?? (startAtTop ? margin : bottom)),
		),
	};
}

// Keep the opposite corner fixed. Measure motion along the diagonal so
// dragging vertically also resizes the stream without changing its aspect.
export function dragPlayer(
	area: Size,
	drag: PlayerDrag,
	dx: number,
	dy: number,
): PlayerBox {
	const { origin, corner } = drag;
	if (!corner)
		return playerFrame(area, {
			...origin,
			left: origin.left + dx,
			top: origin.top + dy,
		});
	const fromLeft = corner.endsWith("west");
	const fromTop = corner.startsWith("north");
	const fixedX = origin.left + (fromLeft ? origin.width : 0);
	const fixedY = origin.top + (fromTop ? origin.height : 0);
	const travel = (fromLeft ? -dx : dx) + (fromTop ? -dy : dy) / ratio;
	const size = fit(origin.width + travel / (1 + 1 / (ratio * ratio)), {
		width: (fromLeft ? fixedX : area.width - fixedX) - margin,
		height: (fromTop ? fixedY : area.height - fixedY) - margin,
	});
	return {
		...size,
		left: fixedX - (fromLeft ? size.width : 0),
		top: fixedY - (fromTop ? size.height : 0),
	};
}
