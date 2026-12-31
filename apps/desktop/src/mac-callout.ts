import type { Rectangle } from "electron";

/** What fits in one line, and in the two a callout has at most. */
const LINE = 28;
const MOST = 56;

// All rectangles use global display coordinates in DIP, including negative origins.
// The host marker window must also call setIgnoreMouseEvents(true).
export function macCallout(
	target: Rectangle,
	text: string,
	area: Rectangle,
	panel: Rectangle,
) {
	const said = Array.from(text.trim().replace(/\s+/g, " "));
	// A step of eight words fits in two lines. Longer text ends at a word.
	const label =
		said.length > MOST
			? said
					.slice(0, MOST - 1)
					.join("")
					.replace(/\s+\S*$/, "") + "…"
			: said.join("");
	if (!label) return null;
	const lines = label.length > LINE ? 2 : 1;
	const left = Math.max(area.x, target.x);
	const top = Math.max(area.y, target.y);
	const right = Math.min(area.x + area.width, target.x + target.width);
	const bottom = Math.min(area.y + area.height, target.y + target.height);
	if (left > right || top > bottom) return null;
	const cx = Math.round((left + right) / 2);
	const cy = Math.round((top + bottom) / 2);
	const w = Math.min(256, Math.max(84, 30 + label.length * 8));
	const h = 20 + lines * 16;
	const gap = 30;
	const clamp = (n: number, min: number, max: number) =>
		Math.max(min, Math.min(n, max));
	for (const side of ["right", "left", "below", "above"]) {
		const horizontal = side === "right" || side === "left";
		const width = w + (horizontal ? gap : 0);
		const height = h + (horizontal ? 0 : gap);
		const x =
			side === "right"
				? Math.ceil(right) + 2
				: side === "left"
					? Math.floor(left) - width - 2
					: clamp(cx - Math.floor(w / 2), area.x, area.x + area.width - width);
		const y =
			side === "below"
				? Math.ceil(bottom) + 2
				: side === "above"
					? Math.floor(top) - height - 2
					: clamp(cy - h / 2, area.y, area.y + area.height - height);
		if (
			x < area.x ||
			y < area.y ||
			x + width > area.x + area.width ||
			y + height > area.y + area.height
		)
			continue;
		if (
			x < panel.x + panel.width &&
			panel.x < x + width &&
			y < panel.y + panel.height &&
			panel.y < y + height
		)
			continue;
		const dx = side === "right" ? gap : 0;
		const dy = side === "below" ? gap : 0;
		const tipX = horizontal
			? dx
				? 3
				: width - 3
			: clamp(cx - x, 6, width - 6);
		const tipY = horizontal
			? clamp(cy - y, 6, height - 6)
			: dy
				? 3
				: height - 3;
		const angle = horizontal ? (dx ? 180 : 0) : dy ? -90 : 90;
		const safe = label
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
		const html = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">
<style>*{pointer-events:none}body{margin:0;overflow:hidden}div{position:absolute;left:${dx}px;top:${dy}px;width:${w - 4}px;height:${h - 4}px;margin:2px;box-sizing:border-box;padding:6.5px 10px;border-radius:16px;background:#244ad1;color:white;border:1.5px solid white;font:600 13px/16px system-ui;text-align:center;overflow:hidden;${lines > 1 ? "display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2" : "white-space:nowrap;text-overflow:ellipsis"}}</style>
<svg width="${width}" height="${height}"><path transform="translate(${tipX} ${tipY}) rotate(${angle})" d="M0 0 L-9 -5 V-2 H-32 V2 H-9 V5 Z" fill="#244ad1" stroke="white" stroke-width="1.5" stroke-linejoin="round"/></svg><div dir="auto">${safe}</div>`;
		return {
			bounds: { x, y, width, height },
			url: "data:text/html;charset=utf-8," + encodeURIComponent(html),
		};
	}
	return null;
}
