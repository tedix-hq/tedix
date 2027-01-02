/**
 * Drawings in a reply from a model on this Mac. They are only shown: nothing
 * here sends input, and a bad drawing never costs the action beside it.
 */
import {
	MAX_DRAWING_COMMANDS,
	screenDrawingSchema,
	type ScreenContext,
	type ScreenDrawing,
} from "@tedix/api-contract/utils/mac-control";

type Screen = Pick<ScreenContext, "width" | "height">;

/**
 * A small model can break off or garble its drawings. The format asks for them
 * after the action, so what stands before them is still a whole step. A step
 * that lost a declaration it had to make is not taken.
 */
export function stepBeforeDrawings(
	content: string,
	declaresShow: boolean,
): unknown {
	for (const match of content.matchAll(/,\s*"drawings"\s*:/g)) {
		try {
			const step = JSON.parse(content.slice(0, match.index) + "}") as {
				action?: unknown;
				showOnly?: unknown;
			};
			if (
				typeof step.action === "string" &&
				(!declaresShow || typeof step.showOnly === "boolean")
			)
				return step;
		} catch {
			// This was inside a text, not the start of the drawings.
		}
	}
}

/**
 * Keeps the valid drawings, moved from the model's 0 to 999 scale to pixels of
 * the picture of the display, as hosted drawings arrive. A radius follows the
 * width, so that a circle stays round.
 */
export function localDrawings(
	value: unknown,
	{ width, height }: Screen,
): ScreenDrawing[] {
	if (!Array.isArray(value)) return [];
	const schema = screenDrawingSchema({ width, height }, true);
	const x = (n: number) => Math.floor((n * width) / 1000);
	const y = (n: number) => Math.floor((n * height) / 1000);
	return value
		.flatMap((item) => {
			const checked = schema.safeParse(item);
			return checked.success ? [checked.data] : [];
		})
		.slice(0, MAX_DRAWING_COMMANDS)
		.map((drawing): ScreenDrawing => {
			switch (drawing.kind) {
				case "clear":
				case "remove":
					return drawing;
				case "polyline":
					return {
						...drawing,
						points: drawing.points.map((p) => ({ x: x(p.x), y: y(p.y) })),
					};
				case "label":
					return { ...drawing, x: x(drawing.x), y: y(drawing.y) };
				case "circle":
				case "arc":
					return {
						...drawing,
						x: x(drawing.x),
						y: y(drawing.y),
						radius: Math.max(1, x(drawing.radius)),
					};
				default:
					return {
						...drawing,
						x: x(drawing.x),
						y: y(drawing.y),
						x2: x(drawing.x2),
						y2: y(drawing.y2),
					};
			}
		});
}
