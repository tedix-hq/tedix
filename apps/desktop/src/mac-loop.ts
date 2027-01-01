/**
 * Notices a task that goes round in circles across windows and menus, and
 * keeps the short list of what it already sent, which a change of window
 * would otherwise lose. No screen text, window title or typed text is kept.
 */
import { repeatsInput, type parseAction } from "./mac-control";
import { shortcutName } from "./mac-risk";

type Action = NonNullable<ReturnType<typeof parseAction>>;
type Picture = { pixels: Uint8Array; width: number; height: number };
type Sent = {
	window: number;
	frame: string;
	pointers: Area[];
	action: Action;
};
/** In thousandths of the picture. */
type Area = { x: number; y: number; width: number; height: number };

const SEEN = 16;
/** How many windows of one task are held back once before they are covered. */
const COVERED = 2;
const TRAIL = 8;
/** Keys whose effect may not show, and which move the task on. */
const moves = new Set(["cmd+c", "cmd+v", "cmd+x", "cmd+z", "cmd+s"]);
/** Only steps that get somewhere, such as a window or a menu, can go round. */
const navigates = (a: Action) =>
	["click", "double_click", "right_click", "open_app", "press"].includes(
		a.action,
	) && !moves.has(shortcutName(a));

const again = (a: Action, b: Action) =>
	a.action === "open_app"
		? b.action === "open_app" && a.text === b.text
		: repeatsInput(a, b);

/**
 * Whether two pictures show the same screen. A caret, the clock and the
 * pointer don't count. A typed digit or an opened menu does.
 */
export function samePicture(a: Picture, b: Picture, ignore: Area[] = []) {
	const { width, height } = a;
	if (width !== b.width || height !== b.height) return false;
	const boxes = ignore.map((area) => ({
		left: (area.x / 1000) * width,
		right: ((area.x + area.width) / 1000) * width,
		top: (area.y / 1000) * height,
		bottom: ((area.y + area.height) / 1000) * height,
	}));
	let left = Math.max(12, Math.floor(width * height * 0.0001));
	// The menu bar has the clock.
	for (let y = Math.ceil(height * 0.035); y < height; y++)
		for (let x = 0; x < width; x++) {
			const i = (y * width + x) * 4;
			if (
				Math.abs(a.pixels[i]! - b.pixels[i]!) < 40 &&
				Math.abs(a.pixels[i + 1]! - b.pixels[i + 1]!) < 40 &&
				Math.abs(a.pixels[i + 2]! - b.pixels[i + 2]!) < 40
			)
				continue;
			if (
				boxes.some(
					(box) =>
						x >= box.left && x < box.right && y >= box.top && y < box.bottom,
				)
			)
				continue;
			if (--left < 0) return false;
		}
	return true;
}

export function macLoops(decode: (frame: string) => Picture) {
	let task = "";
	let seen: Sent[] = [];
	let trail: string[] = [];
	let warned = false;
	let covered = new Set<number>();
	const of = (taskId: string) => {
		if (taskId === task) return;
		task = taskId;
		seen = [];
		trail = [];
		warned = false;
		covered = new Set();
	};
	return {
		/** A step that went to the Mac, from the picture it was planned on. */
		sent(taskId: string, step: Sent, switched: boolean) {
			of(taskId);
			const { action } = step;
			trail.push(
				switched
					? "brought another window forward"
					: action.action === "type"
						? "typed text"
						: action.action === "press"
							? `pressed ${action.text}`
							: action.action === "open_app"
								? `opened ${action.text}`
								: action.action.replace("_", " "),
			);
			trail = trail.slice(-TRAIL);
			// Something was copied or entered: the same screens may come again.
			if (action.action === "type" || moves.has(shortcutName(action))) {
				seen = [];
				warned = false;
			} else if (navigates(action)) seen = [...seen.slice(1 - SEEN), step];
		},
		/**
		 * For a step about to go out. "warn" the first time it would be sent a
		 * third time from the same screen, "stop" after that.
		 */
		check(taskId: string, step: Sent): "warn" | "stop" | undefined {
			of(taskId);
			if (!navigates(step.action)) return;
			const alike = seen.filter(
				(old) => old.window === step.window && again(old.action, step.action),
			);
			if (alike.length < 2) return;
			try {
				const now = decode(step.frame);
				const same = alike.filter((old) =>
					samePicture(decode(old.frame), now, [
						...old.pointers,
						...step.pointers,
					]),
				);
				if (same.length < 2) return;
			} catch {
				// A picture that can't be read proves nothing.
				return;
			}
			if (warned) return "stop";
			warned = true;
			return "warn";
		},
		/**
		 * True the first time the task is about to cover this window: the planner
		 * then gets one chance to note what it needs from it.
		 */
		cover(taskId: string, window: number) {
			of(taskId);
			if (covered.has(window) || covered.size >= COVERED) return false;
			covered.add(window);
			return true;
		},
		/** What to tell the planner when another window comes to the front. */
		history(taskId: string) {
			if (taskId !== task || !trail.length) return;
			return (
				"Steps this task already sent, oldest first, some in other windows: " +
				trail.join("; ") +
				"."
			);
		},
		clear() {
			of("");
		},
	};
}
