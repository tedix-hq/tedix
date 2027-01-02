import {
	screenDrawingSchema,
	type ScreenDrawing,
} from "@tedix/api-contract/utils/mac-control";
import type { BrowserWindow, Rectangle } from "electron";

/**
 * What the model draws, on one click-through panel for each display. It only
 * shows: nothing here can send input, so no command needs approval.
 */

type Shape = Exclude<ScreenDrawing, { kind: "remove" } | { kind: "clear" }>;
type Point = { x: number; y: number };
/** A stroke that is still being played back along its path. */
type Playing = { duration: number; started?: number; shown: number };
type Placed = Shape & { play?: Playing; source?: string };
type Display = { id: number; bounds: Rectangle };

/** More shapes on one display push out the oldest. */
const MOST_SHAPES = 64;
const COLOUR = "#7951d6";
const PLATTER = "#1b1230";
const STROKE = 3;
const LINE = 40;
/** A stroke is played back at this many points a second, within these times. */
const PACE = 800;
const SHORTEST_MS = 250;
const LONGEST_MS = 1200;
const FRAME_MS = 16;
/** How far from a corner a stroke starts to turn, and in how many pieces. */
const TURN = 12;
const PIECES = 5;

const PAGE =
	"data:text/html;charset=utf-8," +
	encodeURIComponent(
		`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none';style-src 'unsafe-inline'">` +
			`<style>*{pointer-events:none;user-select:none}html,body{margin:0;overflow:hidden;background:transparent}svg{display:block;width:100vw;height:100vh;filter:drop-shadow(0 0 1px #000a);font:14px/18px system-ui}</style><body></body>`,
	);

const text = (value: string) =>
	value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const n = (value: number) => Math.round(value * 10) / 10;

const between = (a: Point, b: Point, part: number) => ({
	x: a.x + (b.x - a.x) * part,
	y: a.y + (b.y - a.y) * part,
});
const distance = (a: Point, b: Point) => Math.hypot(b.x - a.x, b.y - a.y);
const measure = (path: Point[]) =>
	path.slice(1).reduce((sum, p, index) => sum + distance(path[index]!, p), 0);

/**
 * Rounds the corners only: both ends stay, and so does every straight part
 * further than `TURN` from a corner, so that a pointed shape keeps its look.
 */
function smooth(points: Point[]) {
	const path = [points[0]!];
	for (let index = 1; index < points.length - 1; index++) {
		const [before, corner, after] = points.slice(index - 1, index + 2) as [
			Point,
			Point,
			Point,
		];
		const cut = (to: Point) =>
			between(corner, to, Math.min(0.5, TURN / (distance(corner, to) || 1)));
		const from = cut(before);
		const to = cut(after);
		for (let piece = 0; piece <= PIECES; piece++) {
			const part = piece / PIECES;
			path.push(
				between(between(from, corner, part), between(corner, to, part), part),
			);
		}
	}
	path.push(points.at(-1)!);
	return path;
}

/** The first `part` of the path's length. */
function upTo(path: Point[], part: number) {
	if (part >= 1) return path;
	let left = measure(path) * part;
	const found = [path[0]!];
	for (const next of path.slice(1)) {
		const last = found.at(-1)!;
		const long = distance(last, next);
		if (long >= left) {
			if (left > 0) found.push(between(last, next, left / long));
			break;
		}
		found.push(next);
		left -= long;
	}
	return found;
}

function lines(value: string) {
	const found: string[] = [];
	for (const paragraph of value.split("\n")) {
		let line = "";
		for (let word of paragraph.split(/\s+/).filter(Boolean)) {
			if (line && line.length + 1 + word.length > LINE) {
				found.push(line);
				line = "";
			}
			while (word.length > LINE) {
				found.push(word.slice(0, LINE));
				word = word.slice(LINE);
			}
			line = line ? `${line} ${word}` : word;
		}
		if (line) found.push(line);
	}
	return found;
}

/** One shape, already in the panel's own points. */
function element(shape: Shape, size: Rectangle) {
	const colour = text(shape.colour ?? COLOUR);
	const stroke = `fill="none" stroke="${colour}" stroke-width="${shape.width ?? STROKE}" stroke-linecap="round" stroke-linejoin="round"`;
	const id = `data-id="${text(shape.id)}"`;
	switch (shape.kind) {
		case "box":
		case "rect":
		case "fill":
		case "platter": {
			const x = Math.min(shape.x, shape.x2);
			const y = Math.min(shape.y, shape.y2);
			const place = `x="${n(x)}" y="${n(y)}" width="${n(Math.abs(shape.x2 - shape.x))}" height="${n(Math.abs(shape.y2 - shape.y))}"`;
			if (shape.kind === "rect") return `<rect ${id} ${place} ${stroke}/>`;
			if (shape.kind === "box")
				return `<rect ${id} ${place} rx="10" ${stroke}/>`;
			// A colour with its own transparency keeps it.
			const solid = (shape.colour?.length ?? 0) < 9;
			return shape.kind === "fill"
				? `<rect ${id} ${place} fill="${colour}"${solid ? ' fill-opacity="0.25"' : ""}/>`
				: `<rect ${id} ${place} rx="10" fill="${text(shape.colour ?? PLATTER)}"${solid ? ' fill-opacity="0.88"' : ""}/>`;
		}
		case "line":
			return `<line ${id} x1="${n(shape.x)}" y1="${n(shape.y)}" x2="${n(shape.x2)}" y2="${n(shape.y2)}" ${stroke}/>`;
		case "circle":
			return `<circle ${id} cx="${n(shape.x)}" cy="${n(shape.y)}" r="${n(shape.radius)}" ${stroke}/>`;
		case "arc": {
			const { x, y, radius: r, startAngle, endAngle } = shape;
			// Clockwise from the right; equal ends are the whole circle.
			const sweep = (((endAngle - startAngle) % 360) + 360) % 360;
			if (!sweep)
				return `<circle ${id} cx="${n(x)}" cy="${n(y)}" r="${n(r)}" ${stroke}/>`;
			const at = (degrees: number) => {
				const angle = (degrees * Math.PI) / 180;
				return `${n(x + r * Math.cos(angle))} ${n(y + r * Math.sin(angle))}`;
			};
			return `<path ${id} d="M ${at(startAngle)} A ${n(r)} ${n(r)} 0 ${sweep > 180 ? 1 : 0} 1 ${at(startAngle + sweep)}" ${stroke}/>`;
		}
		case "polyline":
			return `<polyline ${id} points="${shape.points.map((p) => `${n(p.x)},${n(p.y)}`).join(" ")}" ${stroke}/>`;
		case "label": {
			const rows = lines(shape.text);
			const wide = Math.max(0, ...rows.map((row) => row.length)) * 8;
			// Kept on the display, so that it can be read near an edge.
			const x = Math.max(4, Math.min(shape.x, size.width - wide - 4));
			const y = Math.max(
				4,
				Math.min(shape.y, size.height - rows.length * 18 - 4),
			);
			const look =
				shape.textStyle === "bold"
					? ' font-weight="700"'
					: shape.textStyle === "monospace"
						? ' font-family="ui-monospace, monospace"'
						: "";
			return `<text ${id} fill="${text(shape.colour ?? "#ffffff")}" stroke="${PLATTER}" stroke-width="3" stroke-linejoin="round" paint-order="stroke" dominant-baseline="text-before-edge"${look}>${rows
				.map(
					(row, index) =>
						`<tspan x="${n(x)}" y="${n(y + index * 18)}" dir="auto">${text(row)}</tspan>`,
				)
				.join("")}</text>`;
		}
	}
}

/**
 * With `still` true, for Reduce Motion, a stroke shows complete at once.
 */
export function macOverlay(
	Window: typeof BrowserWindow,
	protect: boolean,
	still: () => boolean = () => false,
) {
	const panels = new Map<
		number,
		{
			window: BrowserWindow;
			loaded: Promise<unknown>;
			size: Rectangle;
			shapes: Map<string, Placed>;
		}
	>();
	let closed = false;
	let frames: ReturnType<typeof setInterval> | undefined;

	const playing = (shapes: Map<string, Placed>) =>
		[...shapes.values()].some((shape) => shape.play);
	function halt() {
		clearInterval(frames);
		frames = undefined;
	}
	/** Frames only while a stroke is being played. */
	function tick() {
		let more = false;
		for (const [display, panel] of panels)
			if (playing(panel.shapes)) {
				more = true;
				paint(display);
			}
		if (!more) halt();
	}
	/** The shape as this frame shows it. */
	function frame(shape: Placed): Shape {
		const { play } = shape;
		if (!play || shape.kind !== "polyline") return shape;
		const now = performance.now();
		play.started ??= now;
		const time = still() ? 1 : (now - play.started) / play.duration;
		if (time >= 1) {
			delete shape.play;
			return shape;
		}
		// Gathers speed and slows down again.
		play.shown = time * time * (3 - 2 * time);
		return { ...shape, points: upTo(shape.points, play.shown) };
	}

	function drop(display: number) {
		const panel = panels.get(display);
		panels.delete(display);
		if (panel && !panel.window.isDestroyed()) panel.window.destroy();
	}
	function clear() {
		halt();
		for (const display of panels.keys()) drop(display);
	}
	function open({ id, bounds }: Display) {
		const window = new Window({
			type: "panel",
			...bounds,
			transparent: true,
			frame: false,
			focusable: false,
			show: false,
			skipTaskbar: true,
			hasShadow: false,
			resizable: false,
			movable: false,
			// Lets macOS place it over the menu bar.
			enableLargerThanScreen: true,
			webPreferences: {
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
			},
		});
		window.setContentProtection(protect);
		window.setIgnoreMouseEvents(true);
		// Above menus.
		window.setAlwaysOnTop(true, "screen-saver");
		window.setVisibleOnAllWorkspaces(true, {
			visibleOnFullScreen: true,
			skipTransformProcessType: true,
		});
		const loaded = window.loadURL(PAGE).then(() => {
			if (window.isDestroyed()) return;
			window.showInactive();
			window.setBounds(bounds);
		});
		const panel = {
			window,
			loaded,
			size: bounds,
			shapes: new Map<string, Placed>(),
		};
		panels.set(id, panel);
		// A panel that can't load is made again by the next drawing.
		void loaded.catch(() => {
			if (panels.get(id) === panel) drop(id);
		});
		return panel;
	}
	function paint(display: number) {
		const panel = panels.get(display);
		if (!panel) return;
		void panel.loaded
			.then(() => {
				if (panel.window.isDestroyed()) return;
				const { width, height } = panel.size;
				const markup = `<svg viewBox="0 0 ${width} ${height}">${[
					...panel.shapes.values(),
				]
					.map((shape) => element(frame(shape), panel.size))
					.join("")}</svg>`;
				return panel.window.webContents.executeJavaScript(
					`document.body.innerHTML = ${JSON.stringify(markup)}; undefined`,
				);
			})
			.catch(() => {});
	}

	return {
		/**
		 * For an interruption or the end of a task: strokes stay as far as they
		 * have been shown, and no further frame follows.
		 */
		stop() {
			halt();
			for (const { shapes } of panels.values())
				for (const [id, shape] of shapes) {
					const { play } = shape;
					if (!play || shape.kind !== "polyline") continue;
					delete shape.play;
					if (play.started === undefined) shapes.delete(id);
					else shape.points = upTo(shape.points, play.shown);
				}
		},
		/**
		 * Commands are in the coordinates of `picture`, which shows `shown` of the
		 * screen. Local plans count in thousandths: give 1000 by 1000. What does
		 * not match the schema is left out.
		 */
		draw(
			display: Display,
			commands: readonly unknown[],
			picture: { width: number; height: number },
			shown: Rectangle = display.bounds,
		) {
			if (closed) return;
			const schema = screenDrawingSchema(picture);
			const sx = shown.width / picture.width;
			const sy = shown.height / picture.height;
			const x = (value: number) => shown.x - display.bounds.x + value * sx;
			const y = (value: number) => shown.y - display.bounds.y + value * sy;
			let changed = false;
			for (const raw of commands) {
				const parsed = schema.safeParse(raw);
				if (!parsed.success) continue;
				const command = parsed.data;
				if (command.kind === "clear") {
					clear();
					continue;
				}
				let panel = panels.get(display.id);
				if (command.kind === "remove") {
					changed = !!panel?.shapes.delete(command.id) || changed;
					continue;
				}
				panel ??= open(display);
				let shape: Placed =
					command.kind === "polyline"
						? {
								...command,
								points: smooth(
									command.points.map((p) => ({ x: x(p.x), y: y(p.y) })),
								),
							}
						: "x2" in command
							? {
									...command,
									x: x(command.x),
									y: y(command.y),
									x2: x(command.x2),
									y2: y(command.y2),
								}
							: "radius" in command
								? {
										...command,
										x: x(command.x),
										y: y(command.y),
										radius: command.radius * sx,
									}
								: { ...command, x: x(command.x), y: y(command.y) };
				if (shape.kind === "polyline") {
					const source = JSON.stringify(shape.points);
					const before = panel.shapes.get(shape.id);
					// The same stroke sent again is not played a second time.
					const play =
						before?.source === source
							? before.play
							: {
									duration: Math.max(
										SHORTEST_MS,
										Math.min(LONGEST_MS, (measure(shape.points) / PACE) * 1000),
									),
									shown: 0,
								};
					shape = { ...shape, source, play };
				}
				// The same id replaces, and keeps its place in the stack.
				panel.shapes.set(shape.id, shape);
				if (panel.shapes.size > MOST_SHAPES)
					panel.shapes.delete(panel.shapes.keys().next().value!);
				changed = true;
			}
			if (!changed) return;
			if (panels.get(display.id)?.shapes.size === 0) drop(display.id);
			else {
				paint(display.id);
				const shapes = panels.get(display.id)?.shapes;
				if (shapes && playing(shapes)) frames ??= setInterval(tick, FRAME_MS);
			}
		},
		clear,
		/** Nothing is drawn after this, also by a reply that arrives late. */
		close() {
			closed = true;
			clear();
		},
	};
}
