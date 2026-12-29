import type { OutputPlace, PersonPlace } from "../lib/output-places";

/** A place is sent at most this often while someone moves or types. */
const REPORT_MS = 200;
/** A name shows for this long after its person moved; the mark stays. */
const NAME_MS = 3000;

const COLORS = [
	"#d93025",
	"#1a73e8",
	"#188038",
	"#a65a00",
	"#9334e6",
	"#007b83",
	"#c2185b",
];

const CSS = `
.people-places{position:fixed;inset:0;pointer-events:none;z-index:3;overflow:hidden}
.people-places div{position:absolute;box-sizing:border-box;border:2px solid var(--person);border-radius:2px}
.people-places div[data-caret]{border-width:0 0 0 2px;border-radius:0}
.people-places span{position:absolute;left:-2px;bottom:100%;max-width:160px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;padding:1px 5px;border-radius:3px 3px 3px 0;background:var(--person);color:#fff;font:600 11px/15px system-ui,sans-serif;opacity:0;transition:opacity .15s}
.people-places span[data-under]{bottom:auto;top:100%;border-radius:0 3px 3px 3px}
.people-places span[data-shown]{opacity:1}
@media print{.people-places{display:none}}
`;

type Box = Pick<DOMRect, "left" | "top" | "width" | "height">;

const colorOf = (key: string) => {
	let sum = 0;
	for (const letter of key) sum = (sum * 31 + letter.charCodeAt(0)) >>> 0;
	return COLORS[sum % COLORS.length]!;
};

/**
 * Tells the others in this file where this person is, and marks where they
 * are: a caret in a document, a frame around a cell or a slide element.
 */
export function mountPeoplePlaces({
	bridge,
	slot,
	root,
	place,
	locate,
}: {
	bridge: { call<T = unknown>(method: string, args?: unknown): Promise<T> };
	slot: string;
	/** What scrolls and changes with the file. */
	root: HTMLElement;
	/** Where this person is, or null when nowhere yet. */
	place: () => OutputPlace | null;
	/**
	 * The spot on screen, and the area of the editor it must lie in. Null when
	 * it is not on screen.
	 */
	locate: (at: OutputPlace) => { box: Box; within: Box } | null;
}) {
	const style = document.createElement("style");
	style.textContent = CSS;
	const layer = document.createElement("div");
	layer.className = "people-places";
	// The list of people above the file already names them.
	layer.setAttribute("aria-hidden", "true");
	document.head.append(style);
	document.body.append(layer);

	let people: PersonPlace[] = [];
	const marks = new Map<
		string,
		{ node: HTMLElement; name: HTMLElement; at: string; since: number }
	>();
	let sent = "null";
	let onScreen = true;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let fade: typeof timer;
	let frame = 0;

	function draw() {
		frame = 0;
		clearTimeout(fade);
		const now = Date.now();
		let next = 0;
		for (const person of people) {
			let mark = marks.get(person.key);
			if (!mark) {
				const node = document.createElement("div");
				const name = document.createElement("span");
				node.style.setProperty("--person", colorOf(person.key));
				node.append(name);
				layer.append(node);
				mark = { node, name, at: "", since: now };
				marks.set(person.key, mark);
			}
			const { node, name } = mark;
			const at = `${person.target}:${person.anchor}:${person.head}`;
			if (mark.at !== at) {
				mark.at = at;
				mark.since = now;
			}
			if (name.textContent !== person.name) name.textContent = person.name;
			const found = locate(person);
			const inside =
				!!found &&
				found.box.left + found.box.width / 2 >= found.within.left &&
				found.box.left + found.box.width / 2 <=
					found.within.left + found.within.width &&
				found.box.top + found.box.height / 2 >= found.within.top &&
				found.box.top + found.box.height / 2 <=
					found.within.top + found.within.height;
			node.hidden = !inside;
			if (!found || !inside) {
				node.style.display = "none";
				continue;
			}
			const { left, top, width, height } = found.box;
			node.style.display = "";
			node.toggleAttribute("data-caret", width === 0);
			node.style.transform = `translate(${left}px,${top}px)`;
			node.style.width = `${width || 2}px`;
			node.style.height = `${height}px`;
			name.toggleAttribute("data-under", top - found.within.top < 18);
			const left_ = NAME_MS - (now - mark.since);
			name.toggleAttribute("data-shown", left_ > 0);
			if (left_ > 0) next = next ? Math.min(next, left_) : left_;
		}
		for (const [key, { node }] of marks)
			if (!people.some((person) => person.key === key)) {
				node.remove();
				marks.delete(key);
			}
		if (next) fade = setTimeout(redraw, next + 20);
	}
	function redraw() {
		if (people.length || marks.size) frame ||= requestAnimationFrame(draw);
	}
	function show(next: unknown) {
		people = Array.isArray(next) ? (next as PersonPlace[]) : [];
		redraw();
	}

	function report() {
		timer = undefined;
		const at = onScreen ? place() : null;
		const text = JSON.stringify(at);
		if (text === sent) return;
		sent = text;
		// Without the live connection nobody is told; its return asks again.
		void bridge
			.call("outputs.live", { slot, action: "place", place: at })
			.then(show, () => undefined);
	}
	const moved = () => {
		timer ??= setTimeout(report, REPORT_MS);
		redraw();
	};

	const onMessage = (event: MessageEvent) => {
		if (
			event.source !== window.parent ||
			event.data?.jsonrpc !== "2.0" ||
			event.data.method !== "tedix/output-live"
		)
			return;
		const { params } = event.data;
		if (params?.t === "live.people" && params.slot === slot)
			show(params.people);
		else if (params?.t === "live.connection") {
			if (!params.connected) return show([]);
			sent = "";
			moved();
		}
	};
	const events = ["keyup", "pointerup", "input", "focusin"] as const;
	const changes = new MutationObserver(moved);
	changes.observe(root, {
		subtree: true,
		childList: true,
		characterData: true,
		attributes: true,
		attributeFilter: ["style", "class", "aria-pressed"],
	});
	// An editor kept open behind another file is not where this person is.
	const seen =
		typeof IntersectionObserver === "function"
			? new IntersectionObserver((entries) => {
					onScreen = entries.at(-1)!.isIntersecting;
					moved();
				})
			: undefined;
	seen?.observe(root);
	for (const event of events) window.addEventListener(event, moved, true);
	window.addEventListener("message", onMessage);
	window.addEventListener("scroll", redraw, true);
	window.addEventListener("resize", redraw);
	moved();

	return {
		/** This person changed the file: move the others' places along with it. */
		shift(move: (position: number) => number) {
			for (const person of people) {
				person.anchor = move(person.anchor);
				person.head = move(person.head);
			}
		},
		stop() {
			clearTimeout(timer);
			clearTimeout(fade);
			cancelAnimationFrame(frame);
			changes.disconnect();
			seen?.disconnect();
			for (const event of events)
				window.removeEventListener(event, moved, true);
			window.removeEventListener("message", onMessage);
			window.removeEventListener("scroll", redraw, true);
			window.removeEventListener("resize", redraw);
			layer.remove();
			style.remove();
		},
	};
}
