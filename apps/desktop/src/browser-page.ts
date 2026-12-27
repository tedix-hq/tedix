import type { BrowserAction } from "@tedix/api-contract/schemas/machine-tool-inputs";

export type PagePoint = { x: number; y: number };
export type PageArea = PagePoint & { width: number; height: number };
/** The page as a picture of it must match. */
export type PageLook = {
	document: string;
	width: number;
	height: number;
	/** Password, code and card fields, and pages embedded in this one. */
	hidden: PageArea[];
};
/** What the page found, for a step that needs real input or a picture. */
export type PageAnswer =
	| string
	| { point: PagePoint }
	| { focus: "ready" }
	| PageLook;

// Runs in an isolated Chromium world. Keep references here so a page change
// cannot turn a stale target number into a click on a different element.
export function operatePage(
	action: BrowserAction,
	origin: string,
	epoch: number,
	/** A drag asks for its start and, once it is under way, for its end. */
	dropping = false,
	/** The page keeps a field where only the debugger can see it. */
	closedFields = false,
): PageAnswer {
	if (location.origin !== origin) return "Outside approved site";
	const state = globalThis as typeof globalThis & {
		targets?: Map<string, HTMLElement>;
		epoch?: number;
		/** Tells this document from the next one on the same site. */
		documentId?: string;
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
	/** Whether a field takes a password, a one-time code or card details. */
	function secret(
		node: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
	) {
		const text = node instanceof HTMLSelectElement ? null : node;
		const words = [
			node.name,
			node.id,
			text?.placeholder,
			node.getAttribute("autocomplete"),
			node.getAttribute("aria-label"),
			...(node.getAttribute("aria-labelledby") ?? "")
				.split(/\s+/)
				.map((id) => id && document.getElementById(id)?.textContent),
			...Array.from(node.labels ?? [], (label) => label.textContent),
		]
			.join(" ")
			.replace(/([a-z])([A-Z])/g, "$1 $2")
			.replace(/[\s_.:-]+/g, " ")
			.toLowerCase();
		const length = text?.maxLength ?? -1;
		const short = length > 0 && length <= 10;
		return (
			passwords.has(node) ||
			node.type === "password" ||
			length === 1 ||
			getComputedStyle(node).getPropertyValue("-webkit-text-security") !==
				"none" ||
			/passw|passphrase|passcode|\bpwd?\b|kennwort|one ?time|einmal|\bt?otp|\bpin\b|\btan\b|\b[2m]fa\b|two ?factor|\bcc (number|csc|exp|name|type|given|family|additional)|card ?number|kartennummer|\bcv[cv]|\bcsc\b/.test(
				words,
			) ||
			/(verif\w*|security|auth\w*|confirm\w*|log ?in|sign ?in|sms|access|backup|recovery|digit|enter( the| your)?) ?code|(sicherheits|bestätigungs|verifizierungs|anmelde|zugangs)-?code/.test(
				words,
			) ||
			(/code\b/.test(words) &&
				(short || node.inputMode === "numeric") &&
				!/zip|post|promo|coupon|discount|voucher|gift|country|area|dial/.test(
					words,
				))
		);
	}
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
				"button,a[href],input,textarea,select,summary,[draggable=true],[aria-haspopup],[tabindex]:not([tabindex^='-'])" +
					"button checkbox combobox link menuitem menuitemcheckbox menuitemradio option radio slider switch tab treeitem"
						.split(" ")
						.map((role) => `,[role=${role}]`)
						.join(""),
			),
		).filter(
			(node) =>
				visible(node) && !node.matches(":disabled,input[type=password]"),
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
	/** The page's text; on a long page, from what is on screen onwards. */
	function pageText() {
		const all = document.body.innerText;
		if (all.length <= 5000) return all;
		const walker = document.createTreeWalker(
			document.body,
			NodeFilter.SHOW_TEXT,
		);
		let text = "";
		while (text.length < 5000 && walker.nextNode()) {
			const parent = walker.currentNode.parentElement;
			const part = plain(walker.currentNode.textContent);
			if (
				part &&
				parent &&
				!parent.closest("script,style,noscript,textarea,select") &&
				visible(parent) &&
				(text || onScreen(rangeOf(walker.currentNode)))
			)
				text += `${part}\n`;
		}
		return text || all;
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
		return { point: { x, y } };
	}

	if (action.action === "snapshot") {
		const targets = new Map<string, HTMLElement>();
		state.targets = targets;
		state.epoch = epoch;
		const listed = [];
		for (const node of controls().slice(0, 60)) {
			const target = crypto.randomUUID();
			targets.set(target, node);
			listed.push({
				target,
				kind: node.matches("input[type=file]")
					? "file"
					: node.getAttribute("role") || node.localName,
				label: label(node),
				...(node.matches("[draggable=true]") ? { draggable: true } : {}),
				...(node instanceof HTMLSelectElement
					? {
							options: Array.from(node.options)
								.slice(0, 30)
								.map((option) => plain(option.label).slice(0, 60)),
							...(secret(node)
								? {}
								: {
										selected: Array.from(node.selectedOptions, (option) =>
											plain(option.label).slice(0, 60),
										).slice(0, 10),
									}),
						}
					: {}),
			});
		}
		const snapshot = {
			origin,
			text: pageText().slice(0, 5000),
			controls: listed,
		};
		while (JSON.stringify(snapshot).length > 19500 && listed.length)
			listed.pop();
		while (JSON.stringify(snapshot).length > 19500)
			snapshot.text = snapshot.text.slice(0, -500);
		return JSON.stringify(snapshot);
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
	if (action.action === "screenshot") {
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
		area.scrollBy({
			left: action.x ?? 0,
			top: action.y ?? 0,
			behavior: "instant",
		});
		return `Scrolled. Now at ${Math.floor(area.scrollTop)} of ${area.scrollHeight - area.clientHeight} down${across ? ` and ${Math.floor(area.scrollLeft)} of ${area.scrollWidth - area.clientWidth} across` : ""}.`;
	}
	if (action.action === "hover") {
		const node =
			action.text === undefined ? named(action.target) : placeOf(action.text);
		if (typeof node === "string") return node;
		return node ? pointAt(node, "center") : STALE;
	}
	if (action.action === "drag") {
		if (dropping) {
			const place =
				action.toText === undefined ? named(action.to) : placeOf(action.toText);
			state.targets?.clear();
			if (typeof place === "string") return place;
			return place ? pointAt(place, "nearest") : STALE;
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
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement)
			active = active.shadowRoot.activeElement;
		if (active?.matches(FRAMES))
			return "The focus is inside an embedded page. Request human control.";
		const key = action.key.replace(/^Shift\+(?=.{2})/, "");
		if (active instanceof HTMLSelectElement && !/^(Tab|Escape)$/.test(key))
			return "Use select for this list";
		if (
			!/^(Tab|Enter|Escape)$/.test(key) &&
			(isField(active)
				? secret(active)
				: closedFields && active && !isNative(active))
		)
			return "Request human control for this field";
		state.targets?.clear();
		return { focus: "ready" };
	}

	if (
		action.action !== "click" &&
		action.action !== "type" &&
		action.action !== "select" &&
		action.action !== "upload"
	)
		return "Unsupported action";
	const node = named(action.target, action.action === "upload");
	if (!node)
		return named(action.target, true) ? "Use upload for this control" : STALE;
	state.targets?.clear();
	node.scrollIntoView({ block: "center" });
	if (action.action === "click" || action.action === "upload") {
		node.focus({ preventScroll: true });
		node.click();
		return "Clicked";
	}
	if (action.action === "select") {
		if (!(node instanceof HTMLSelectElement))
			return "This is not a list with options. Click it instead.";
		if (secret(node)) return "Request human control for this field";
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
	if (
		!(
			node instanceof HTMLTextAreaElement ||
			(node instanceof HTMLInputElement &&
				["email", "text", "url", "search", "tel"].includes(node.type))
		) ||
		node.readOnly ||
		secret(node)
	)
		return "Request human control for this field";
	node.focus({ preventScroll: true });
	node.value = action.text;
	node.dispatchEvent(new Event("input", { bubbles: true }));
	node.dispatchEvent(new Event("change", { bubbles: true }));
	return "Typed";
}
