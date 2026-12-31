export type SlideBox = { x: number; y: number; width: number; height: number };

const SLIDE = { width: 1_200, height: 675 };
const MARGIN = 36;
const GAP = 24;
/** A picture smaller than this is no use beside the text. */
const MIN = { width: 240, height: 150 };
/** Trying every free rectangle costs the fourth power of this. */
const MAX_BOXES = 12;

/**
 * The largest place for something shaped like `size` that covers none of the
 * `taken` boxes: beside or below the text already on the slide. It never grows
 * past `size`. Undefined when the slide is too full.
 */
export function slideRoom(
	taken: readonly SlideBox[],
	size: { width: number; height: number },
): SlideBox | undefined {
	if (taken.length > MAX_BOXES || !(size.width > 0) || !(size.height > 0))
		return undefined;
	const edges = (start: "x" | "y", length: "width" | "height") => {
		const end = SLIDE[length] - MARGIN;
		const free = [
			MARGIN,
			end,
			...taken.flatMap((box) => [
				box[start] - GAP,
				box[start] + box[length] + GAP,
			]),
		].filter((at) => at >= MARGIN && at <= end);
		return [...new Set(free)].sort((a, b) => a - b);
	};
	const xs = edges("x", "width"),
		ys = edges("y", "height");
	let best: SlideBox | undefined;
	for (const left of xs)
		for (const right of xs)
			for (const top of ys)
				for (const bottom of ys) {
					const scale = Math.min(
						1,
						(right - left) / size.width,
						(bottom - top) / size.height,
					);
					const width = Math.round(size.width * scale),
						height = Math.round(size.height * scale);
					if (
						width < Math.min(MIN.width, size.width) ||
						height < Math.min(MIN.height, size.height) ||
						(best && width * height <= best.width * best.height) ||
						taken.some(
							(box) =>
								box.x < right &&
								box.x + box.width > left &&
								box.y < bottom &&
								box.y + box.height > top,
						)
					)
						continue;
					best = {
						x: Math.round((left + right - width) / 2),
						y: Math.round((top + bottom - height) / 2),
						width,
						height,
					};
				}
	return best;
}
