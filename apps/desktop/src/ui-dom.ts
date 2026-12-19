export type Child = Node | string | false | undefined | null;
export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className = "",
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	node.append(...children.filter((child): child is Node | string => !!child));
	return node;
}

/** Buttons whose action still runs, by key: the words they show meanwhile. */
const running = new Map<string, string>();
/** Buttons that just finished, by key: a short result such as "Copied". */
const finished = new Map<string, string>();
let ranChanged = () => {};
/** The page redraws when a button starts or stops working. */
export function onButtonsChange(redraw: () => void): void {
	ranChanged = redraw;
}

interface ButtonOptions {
	/** Shown with a spinner from the click until the action settles, e.g. "Checking…". */
	pending?: string;
	/** Shown for a moment after the action succeeds, e.g. "Copied". */
	done?: string;
	/** Tells apart buttons with the same words, such as each row's "Open". */
	key?: string;
}

/**
 * A button. When its action returns a promise and `pending` is given, it
 * shows a spinner and those words at once and stays disabled until the
 * action settles, across redraws; the row then shows the result.
 */
export function button(
	label: string,
	kind: "primary" | "plain" | "quiet" | "link",
	click: () => unknown,
	disabled = false,
	options: ButtonOptions = {},
): HTMLButtonElement {
	const key = options.key ?? label;
	const busy = running.get(key);
	const result = finished.get(key);
	const node = el(
		"button",
		kind === "link" ? "link" : `btn ${kind === "plain" ? "" : kind}`,
		busy !== undefined && el("span", "spinner"),
		busy ?? result ?? label,
	);
	node.type = "button";
	node.disabled = disabled || busy !== undefined;
	if (busy !== undefined) node.setAttribute("aria-busy", "true");
	node.dataset.key = key;
	node.onclick = () => {
		const outcome = click();
		if (!(outcome instanceof Promise)) return;
		if (options.pending) {
			running.set(key, options.pending);
			ranChanged();
		}
		void outcome.then(
			() => {
				running.delete(key);
				if (options.done) {
					finished.set(key, options.done);
					setTimeout(() => {
						finished.delete(key);
						ranChanged();
					}, 1500);
				}
				ranChanged();
			},
			() => {
				running.delete(key);
				ranChanged();
			},
		);
	};
	return node;
}

/** Puts focus back on the element with the same key after a redraw. */
export function keepFocus(redraw: () => void): void {
	const active = document.activeElement as HTMLElement | null;
	const key = active?.dataset?.key;
	const caret =
		active instanceof HTMLInputElement && active.type !== "checkbox"
			? active.selectionStart
			: null;
	redraw();
	if (!key) return;
	const again = [...document.querySelectorAll<HTMLElement>("[data-key]")].find(
		(node) => node.dataset.key === key,
	);
	again?.focus();
	if (again instanceof HTMLInputElement && caret !== null)
		again.setSelectionRange(caret, caret);
}
