import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { isSecretField } from "@tedix/api-contract/utils/browser-secret-field";

export type PagePoint = { x: number; y: number };
export type PageArea = PagePoint & { width: number; height: number };
/** The page as a picture of it must match. */
export type PageLook = {
	document: string;
	width: number;
	height: number;
	/** Password, code and card fields, and pages embedded in this one. */
	hidden: PageArea[];
	/** Scrolls and resizes so far: the page can move and be back between looks. */
	moves: number;
};
/** What the page found, for a step that needs real input or a picture. */
export type PageAnswer =
	| string
	/** `width` is the page's own, to find the point in the window. */
	| { point: PagePoint; width: number }
	| { focus: "ready" }
	| PageLook;
/** What a step may do in the page, beside its own input. */
export type PageStep = {
	/** Aim finds the target; drop locates the end of a drag in progress. */
	phase: "aim" | "act" | "drop";
	/** The page keeps a field where only the debugger can see it. */
	closedFields: boolean;
};

// Runs in an isolated Chromium world. Keep references here so a page change
// cannot turn a stale target number into a click on a different element.
export function operatePage(
	action: BrowserAction,
	origin: string,
	epoch: number,
	isSecret: typeof isSecretField,
	{ phase, closedFields }: PageStep,
): PageAnswer | Promise<string> {
	if (location.origin !== origin) return "Outside approved site";
	const state = globalThis as typeof globalThis & {
		targets?: Map<string, HTMLElement>;
		epoch?: number;
		/** The controls as last counted, so that reading on skips none. */
		counted?: HTMLElement[];
		/** Tells this document from the next one on the same site. */
		documentId?: string;
		moved?: { times: number };
		/** Password fields seen so far: a page can show one as ordinary text. */
		passwords?: WeakSet<Element>;
	};
	const FRAMES = "iframe,frame,object,embed,fencedframe";
	const STALE = "Take a fresh snapshot";
	const passwords = (state.passwords ??= new WeakSet());
	/** The page and every open shadow root in it. */
	function roots() {
		const found: Array<Document | ShadowRoot> = [document];
		for (const root of found)
			for (const node of root.querySelectorAll("*"))
				if (node.shadowRoot) found.push(node.shadowRoot);
		return found;
	}
	for (const root of roots())
		for (const node of root.querySelectorAll("input[type=password]"))
			passwords.add(node);
	const secret = (node: HTMLElement) => isSecret(node, passwords);
	const isField = (
		node: Element | null | undefined,
	): node is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =>
		node instanceof HTMLInputElement ||
		node instanceof HTMLTextAreaElement ||
		node instanceof HTMLSelectElement;
	/** Cannot hold a closed shadow root with a field of its own. */
	const isNative = (node: Element) =>
		node === document.body || node.matches("a,button,summary,label,li,td");
	const visible = (node: HTMLElement) =>
		node.isConnected &&
		node.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
		node.getClientRects().length > 0;
	const onScreen = (node: Element | Range) => {
		const rect = node.getBoundingClientRect();
		return (
			rect.bottom > 0 &&
			rect.right > 0 &&
			rect.top < innerHeight &&
			rect.left < innerWidth
		);
	};
	const plain = (text: string | null | undefined) =>
		(text ?? "").replace(/\s+/g, " ").trim();
	const same = (left: string | null | undefined, right: string) =>
		plain(left).toLowerCase() === plain(right).toLowerCase();
	const label = (node: HTMLElement) =>
		(
			node.getAttribute("aria-label") ||
			node.getAttribute("placeholder") ||
			(isField(node) &&
				plain(
					Array.from(node.labels ?? [], (item) => item.innerText).join(" "),
				)) ||
			(node instanceof HTMLSelectElement ? node.name : node.innerText) ||
			""
		).slice(0, 100);
	/** What a tedi can act on, on screen first. */
	function controls() {
		const found = Array.from(
			document.querySelectorAll<HTMLElement>(
				"button,a[href],input,textarea,select,summary,[contenteditable]:read-write,[draggable=true],[aria-haspopup],[tabindex]:not([tabindex^='-'])" +
					"button checkbox combobox link menuitem menuitemcheckbox menuitemradio option radio slider switch tab treeitem"
						.split(" ")
						.map((role) => `,[role=${role}]`)
						.join(""),
			),
		).filter(
			(node) =>
				visible(node) &&
				!node.matches(":disabled,input[type=password],input[type=hidden]") &&
				(!node.isContentEditable || !secret(node)),
		);
		return [
			...found.filter(onScreen),
			...found.filter((node) => !onScreen(node)),
		];
	}
	const scrolls = (node: Element, across: boolean, down: boolean) => {
		if (
			!(down && node.scrollHeight > node.clientHeight + 1) &&
			!(across && node.scrollWidth > node.clientWidth + 1)
		)
			return false;
		if (node === document.scrollingElement) return true;
		const style = getComputedStyle(node);
		return (
			(down &&
				node.scrollHeight > node.clientHeight + 1 &&
				/auto|scroll/.test(style.overflowY)) ||
			(across &&
				node.scrollWidth > node.clientWidth + 1 &&
				/auto|scroll/.test(style.overflowX))
		);
	};
	/** The page's own scrolling, or its largest area that scrolls. */
	function mainScroller(across: boolean, down: boolean) {
		const page = document.scrollingElement;
		if (page && scrolls(page, across, down)) return page;
		let best: Element | null = null;
		let size = 0;
		for (const node of document.querySelectorAll<HTMLElement>("body *")) {
			const area = node.clientWidth * node.clientHeight;
			if (
				area > size &&
				scrolls(node, across, down) &&
				visible(node) &&
				onScreen(node)
			) {
				best = node;
				size = area;
			}
		}
		return best;
	}
	const rangeOf = (node: Node) => {
		const range = document.createRange();
		range.selectNodeContents(node);
		return range;
	};
	/** The page's text, and where what is on screen starts in a long one. */
	function pageText() {
		const body = document.body;
		const all = body?.innerText ?? "";
		if (!body) return { all, shown: 0 };
		if (all.length <= 5000) return { all, shown: 0 };
		const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
		let text = "";
		let shown = -1;
		let pinned = -1;
		const fixed = new WeakMap<Element, boolean>();
		function pinnedToScreen(node: Element): boolean {
			const known = fixed.get(node);
			if (known !== undefined) return known;
			const position = getComputedStyle(node).position;
			const result =
				position === "fixed" ||
				position === "sticky" ||
				(node.parentElement !== null && pinnedToScreen(node.parentElement));
			fixed.set(node, result);
			return result;
		}
		while (walker.nextNode()) {
			const parent = walker.currentNode.parentElement;
			const part = plain(walker.currentNode.textContent);
			if (
				!part ||
				!parent ||
				parent.closest("script,style,noscript,textarea,select") ||
				!visible(parent)
			)
				continue;
			// Sticky navigation stays visible even when the feed has moved on.
			if (shown < 0 && onScreen(rangeOf(walker.currentNode))) {
				if (!pinnedToScreen(parent)) shown = text.length;
				else if (pinned < 0) pinned = text.length;
			}
			text += `${part}\n`;
		}
		return { all: text || all, shown: shown < 0 ? Math.max(0, pinned) : shown };
	}
	/** The one visible place that shows exactly this text. */
	function placeOf(text: string): HTMLElement | string {
		const places = new Set<HTMLElement>();
		const walker = document.createTreeWalker(
			document.body,
			NodeFilter.SHOW_TEXT,
		);
		while (walker.nextNode()) {
			let node = walker.currentNode.parentElement;
			// A label can be split over a few elements.
			for (let depth = 0; node && depth < 3; depth++) {
				if (same(node.textContent, text)) {
					if (visible(node)) places.add(node);
					break;
				}
				node = node.parentElement;
			}
		}
		// The innermost element stands for the ones around it.
		const inner = [...places].filter(
			(place) =>
				![...places].some((other) => other !== place && place.contains(other)),
		);
		if (inner.length > 1)
			return "More than one place shows that text. Use a target from a snapshot.";
		return inner[0] ?? "No visible place shows exactly that text";
	}
	/** Where real input reaches this element, and nothing from another page. */
	function pointAt(node: HTMLElement, block: ScrollLogicalPosition) {
		node.scrollIntoView({ block, inline: "nearest", behavior: "instant" });
		const rect = node.getBoundingClientRect();
		const left = Math.max(0, rect.left);
		const top = Math.max(0, rect.top);
		const x = Math.floor((left + Math.min(innerWidth, rect.right)) / 2);
		const y = Math.floor((top + Math.min(innerHeight, rect.bottom)) / 2);
		const hit = document.elementFromPoint(x, y);
		if (hit?.matches(FRAMES))
			return "That is inside an embedded page. Request human control.";
		if (!hit || !(node.contains(hit) || hit.contains(node)))
			return "Something covers that place. Take a fresh snapshot.";
		return { point: { x, y }, width: innerWidth };
	}

	if (action.action === "snapshot") {
		const { textFrom, controlsFrom } = action;
		const whole = textFrom === undefined && controlsFrom === undefined;
		const readsText = whole || textFrom !== undefined;
		const readsControls = whole || controlsFrom !== undefined;
		// Reading on keeps the targets and the order of the first part.
		const goesOn =
			!whole && state.epoch === epoch && Boolean(state.targets?.size);
		const targets = (goesOn && state.targets) || new Map();
		state.targets = targets;
		state.epoch = epoch;
		const usable = controls();
		const counted = (goesOn && state.counted) || usable;
		state.counted = counted;

		const { all, shown } = readsText ? pageText() : { all: "", shown: 0 };
		const textStart = Math.min(textFrom ?? shown, all.length);
		let text = all.slice(
			textStart,
			textStart + (readsControls ? 9000 : 15_000),
		);
		const firstControl = Math.min(controlsFrom ?? 0, counted.length);
		let nextControl = Math.min(firstControl + 120, counted.length);
		const listed: { at: number; control: object }[] = [];
		for (let at = firstControl; readsControls && at < nextControl; at++) {
			const node = counted[at]!;
			// It may have gone, or become a password field, since it was counted.
			if (!usable.includes(node)) continue;
			const target = crypto.randomUUID();
			targets.set(target, node);
			const control = {
				target,
				kind: node.matches("input[type=file]")
					? "file"
					: node.getAttribute("role") ||
						(node.isContentEditable ? "textbox" : node.localName),
				label: label(node),
				...(node.matches("[draggable=true]") ? { draggable: true } : {}),
				...(node instanceof HTMLSelectElement
					? {
							options: Array.from(node.options)
								.slice(0, 30)
								.map((option) => plain(option.label).slice(0, 60)),
							...(node.options.length > 30
								? { optionsNotListed: node.options.length - 30 }
								: {}),
							...(secret(node)
								? {}
								: {
										selected: Array.from(node.selectedOptions, (option) =>
											plain(option.label).slice(0, 60),
										).slice(0, 10),
									}),
						}
					: {}),
			};
			listed.push({ at, control });
		}
		/** What is missing, and how to read it. */
		const missing = () => {
			const textEnd = textStart + text.length;
			return [
				...(readsText && text.length < all.length
					? [
							`Text ${textStart} to ${textEnd} of ${all.length} characters.`,
							...(textEnd < all.length
								? [`Read on with textFrom ${textEnd}.`]
								: []),
							...(textStart && textFrom === undefined
								? ["Read what is above it with textFrom 0."]
								: []),
						]
					: []),
				...(readsControls && (firstControl || nextControl < counted.length)
					? [
							`Controls ${firstControl} to ${nextControl} of ${counted.length}.`,
							...(nextControl < counted.length
								? [`Read on with controlsFrom ${nextControl}.`]
								: []),
						]
					: []),
			].join(" ");
		};
		const snapshot = () => {
			const incomplete = missing();
			return JSON.stringify({
				origin,
				...(incomplete
					? { incomplete: `This is only part of the page. ${incomplete}` }
					: {}),
				...(readsText ? { text } : {}),
				...(readsControls
					? { controls: listed.map(({ control }) => control) }
					: {}),
			});
		};
		while (snapshot().length > 19500 && listed.length)
			nextControl = listed.pop()!.at;
		while (snapshot().length > 19500) text = text.slice(0, -500);
		return snapshot();
	}
	if (action.action === "wait_for") {
		const { text, control } = action;
		return (
			text === undefined
				? controls().some((node) => same(label(node), control ?? ""))
				: plain(document.body?.innerText)
						.toLowerCase()
						.includes(plain(text).toLowerCase())
		)
			? "Found"
			: "";
	}
	if (action.action === "take_picture") {
		if (!state.moved) {
			const moved = (state.moved = { times: 0 });
			for (const type of ["scroll", "resize"])
				addEventListener(type, () => moved.times++, true);
		}
		const hidden: PageArea[] = [];
		for (const root of roots())
			for (const node of root.querySelectorAll<HTMLElement>(
				`input,textarea,select,${FRAMES}`,
			)) {
				if (isField(node) && !secret(node)) continue;
				const { x, y, width, height } = node.getBoundingClientRect();
				if (width && height) hidden.push({ x, y, width, height });
			}
		return {
			document: (state.documentId ??= crypto.randomUUID()),
			width: innerWidth,
			height: innerHeight,
			hidden,
			moves: state.moved.times,
		};
	}

	/** The element a snapshot of this turn named. */
	function named(id: string | undefined, files = false) {
		const node = id === undefined ? undefined : state.targets?.get(id);
		return state.epoch === epoch &&
			node &&
			visible(node) &&
			!node.matches(":disabled,input[type=password]") &&
			(files || !node.matches("input[type=file]"))
			? node
			: undefined;
	}

	function focused() {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement)
			active = active.shadowRoot.activeElement;
		return active;
	}
	/** Why a key may not go to what has the focus. */
	function keyRefusal(active: Element | null, chord: string) {
		if (active?.matches(FRAMES))
			return "The focus is inside an embedded page. Request human control.";
		const key = chord.replace(/^Shift\+(?=.{2})/, "");
		if (active instanceof HTMLSelectElement && !/^(Tab|Escape)$/.test(key))
			return "Use select for this list";
		if (
			(active instanceof HTMLElement &&
				(isField(active) || active.isContentEditable) &&
				secret(active)) ||
			(!/^(Tab|Enter|Escape)$/.test(key) &&
				closedFields &&
				active &&
				!isField(active) &&
				!isNative(active))
		)
			return "Request human control for this field";
	}
	if (phase === "aim") {
		const node = "target" in action ? named(action.target, true) : undefined;
		// The step itself says what is wrong with the target.
		if (!node) return "";
		node.scrollIntoView({ block: "center", behavior: "instant" });
		const { left, right, top, bottom } = node.getBoundingClientRect();
		return {
			point: {
				x: (Math.max(0, left) + Math.min(innerWidth, right)) / 2,
				y: (Math.max(0, top) + Math.min(innerHeight, bottom)) / 2,
			},
			width: innerWidth,
		};
	}
	if (action.action === "scroll") {
		const across = Boolean(action.x);
		const down = Boolean(action.y);
		let area: Element | null = null;
		if (action.target === undefined) area = mainScroller(across, down);
		else {
			area = named(action.target, true) ?? null;
			if (!area) return STALE;
			while (area && !scrolls(area, across, down)) area = area.parentElement;
		}
		if (!area) return "Nothing here scrolls that way";
		const { scrollTop, scrollLeft } = area;
		area.scrollBy({
			left: action.x ?? 0,
			top: action.y ?? 0,
			behavior: "instant",
		});
		const moved =
			scrollTop !== area.scrollTop || scrollLeft !== area.scrollLeft;
		return `${moved ? "Scrolled" : "No movement"}. Now at ${Math.floor(area.scrollTop)} of ${area.scrollHeight - area.clientHeight} down${across ? ` and ${Math.floor(area.scrollLeft)} of ${area.scrollWidth - area.clientWidth} across` : ""}.`;
	}
	if (action.action === "hover") {
		const node =
			action.text === undefined ? named(action.target) : placeOf(action.text);
		if (typeof node === "string") return node;
		return node ? pointAt(node, "center") : STALE;
	}
	if (action.action === "drag") {
		if (phase === "drop") {
			const place =
				action.toText === undefined ? named(action.to) : placeOf(action.toText);
			state.targets?.clear();
			if (typeof place === "string") return place;
			if (!place) return STALE;
			return pointAt(place, "nearest");
		}
		const node = named(action.target);
		if (!node || (action.to !== undefined && !named(action.to))) return STALE;
		// Dragging in a field would select its text and could move it elsewhere.
		if (isField(node) && node.type !== "range")
			return "A field cannot be dragged";
		return pointAt(node, "center");
	}
	if (action.action === "press") {
		if (action.target !== undefined) {
			const node = named(action.target);
			if (!node) return STALE;
			node.focus();
		}
		const active = focused();
		const refused = keyRefusal(active, action.key);
		if (refused) return refused;
		state.targets?.clear();
		return { focus: "ready" };
	}

	if (
		action.action !== "click" &&
		action.action !== "type" &&
		action.action !== "select" &&
		action.action !== "upload" &&
		action.action !== "download"
	)
		return "Unsupported action";
	const node = named(action.target, action.action === "upload");
	if (!node)
		return named(action.target, true) ? "Use upload for this control" : STALE;
	if ((isField(node) || node.isContentEditable) && secret(node))
		return "Request human control for this field";
	state.targets?.clear();
	node.scrollIntoView({ block: "center" });
	if (
		action.action === "click" ||
		action.action === "upload" ||
		action.action === "download"
	) {
		const name =
			action.action === "click" ? plain(label(node)).slice(0, 120) : "";
		node.focus({ preventScroll: true });
		node.click();
		return name ? `Clicked “${name}”` : "Clicked";
	}
	if (action.action === "select") {
		if (!(node instanceof HTMLSelectElement))
			return "This is not a list with options. Click it instead.";
		const usable = Array.from(node.options).filter(
			(option) => !option.matches(":disabled,:disabled > option"),
		);
		const option =
			usable.find((item) => same(item.label, action.option)) ??
			usable.find((item) => item.value === action.option);
		if (!option) return "This list has no such option";
		for (const item of node.options) item.selected = item === option;
		node.dispatchEvent(new Event("input", { bubbles: true }));
		node.dispatchEvent(new Event("change", { bubbles: true }));
		return `Selected ${plain(option.label)}`;
	}
	const field =
		node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement
			? node
			: null;
	const editable = () =>
		visible(node) &&
		!node.closest("[hidden],[inert],[aria-hidden=true]") &&
		!node.matches(":disabled,[aria-disabled=true],[aria-readonly=true]") &&
		!secret(node) &&
		(field
			? !field.readOnly &&
				(field instanceof HTMLTextAreaElement ||
					["email", "text", "url", "search", "tel"].includes(field.type))
			: !isField(node) &&
				node.hasAttribute("contenteditable") &&
				node.isContentEditable &&
				!node.parentElement?.isContentEditable &&
				!node.shadowRoot &&
				!node.querySelector(
					`input,textarea,select,[contenteditable=false],${FRAMES}`,
				));
	if (!editable()) return "Request human control for this field";
	node.focus({ preventScroll: true });
	if (focused() !== node || !editable()) return STALE;
	if (field) field.select();
	else {
		const selection = document.getSelection();
		if (!selection) return STALE;
		selection.selectAllChildren(node);
	}
	// Keep selection and Chromium's native edit in one task. A later key or
	// debugger command could land in a different frame if focus moves.
	if (focused() !== node || !editable()) return STALE;
	const failed = "Could not verify the draft. Take a fresh snapshot.";
	if (!document.execCommand("insertText", false, action.text)) return failed;
	// Let controlled editors reconcile their state before checking the same node.
	return new Promise<string>((resolve) => {
		requestAnimationFrame(() =>
			requestAnimationFrame(() => {
				const actual = editable()
					? field
						? field.value
						: node.innerText
					: null;
				resolve(
					actual === action.text.replace(/\r\n?/g, "\n") ? "Typed" : failed,
				);
			}),
		);
	});
}
