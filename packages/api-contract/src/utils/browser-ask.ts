import { oneLine } from "@tedix/worker-kit/text";

/**
 * What a person takes from a browser tab into the chat they have open: the
 * page, the text they selected, or an element they clicked. Tedix Desktop and
 * the cloud browser both read the page with the fixed functions below, over the
 * page's debugger connection. No tool or tedi can call them.
 */

export type AskKind = "page" | "selection";
export type AskArea = { x: number; y: number; width: number; height: number };
/** A place in the visible page; both numbers are shares of its width. */
export type AskPoint = { x: number; y: number };
/** The page as a picture of it must match. */
export type AskLook = {
	width: number;
	height: number;
	/** Password, code and card fields, and pages embedded in this one. */
	hidden: AskArea[];
	/** The element the person clicked, where it is now. */
	picked: AskArea | null;
};
/** The visible page at one moment: which element shows where, and what it says. */
type AskRecord = {
	title: string;
	url: string;
	width: number;
	height: number;
	hidden: Array<AskArea & { id: number }>;
	/** From top to bottom, each cell with where it ends and its element's id. */
	rows: Array<{ to: number; cells: Array<[to: number, id: number]> }>;
	/** Every element in `rows` and what it is in. */
	elements: Record<
		number,
		{
			/** The element it is in; 0 for none. */
			parent: number;
			area: AskArea;
			name: string;
			selector: string;
			details: string[];
			/** Its place in `texts`. */
			text: number;
			cut: boolean;
		}
	>;
	texts: string[];
};
export type AskFile =
	| { name: string; type: "text/markdown"; text: string }
	| { name: string; type: "image/jpeg"; base64: string };

/** What the chat did with the files. */
export type AskAnswer = "added" | "full" | "none";
export const ASK_ANSWERS: Record<AskAnswer, string> = {
	added:
		"Added to your message in the chat. Nothing is sent until you press Send.",
	full: "Not added: a message takes 5 files. Remove one, then try again.",
	none: "Open a chat you can write in, then try again.",
};
export const ASK_FAILED =
	"This page could not be read. Reload it, then try again.";

/** One command to the page's debugger connection. */
export type PageSend = (
	method: string,
	params?: Record<string, unknown>,
) => Promise<any>;

type PageText = { title: string; url: string; text: string; cut: boolean };
type PickedElement = PageText & {
	name: string;
	selector: string;
	details: string[];
};
type AskRequest =
	| { kind: AskKind | "look" | "watch" | "watched" | "fields" }
	| { kind: "at" | "pick"; x: number; y: number };
/** Why there is nothing to take, in words for the person. */
type AskRefusal = { refused: string };
/**
 * Runs in the page. Whether a field takes a password, a one-time code or card
 * details. `passwords` holds the password fields seen so far: a page can show
 * one as ordinary text.
 */
export function isSecretField(node: HTMLElement, passwords: WeakSet<Element>) {
	const text =
		node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
			? node
			: null;
	const words = [
		node.getAttribute("name"),
		node.id,
		node.getAttribute("placeholder"),
		node.getAttribute("aria-placeholder"),
		node.getAttribute("autocomplete"),
		node.getAttribute("aria-label"),
		...(node.getAttribute("aria-labelledby") ?? "")
			.split(/\s+/)
			.map((id) => id && document.getElementById(id)?.textContent),
		...Array.from(
			(node instanceof HTMLSelectElement ? node : text)?.labels ?? [],
			(label) => label.textContent,
		),
	]
		.join(" ")
		.replace(/([a-z])([A-Z])/g, "$1 $2")
		.replace(/[\s_.:-]+/g, " ")
		.toLowerCase();
	const length = text?.maxLength ?? -1;
	const short = length > 0 && length <= 10;
	return (
		passwords.has(node) ||
		text?.type === "password" ||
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

/**
 * Runs in an isolated world of the page, so the page's own scripts neither see
 * nor change it. It leaves the page as it is and never reads what a field
 * holds, except the part of an ordinary field the person selected.
 */
function readForAsk(
	request: AskRequest,
	isSecret: typeof isSecretField,
):
	| PageText
	| PickedElement
	| AskRefusal
	| AskLook
	| AskArea
	| string
	| number
	| null {
	const MAX_CHARS = 200_000;
	/** Of a page with little text, this many elements are read for one text. */
	const MAX_READ = 20_000;
	const FRAMES = "iframe,frame,object,embed,fencedframe";
	const world = globalThis as typeof globalThis & {
		passwords?: WeakSet<Element>;
		picked?: Element;
		ids?: WeakMap<Element, number>;
		lastId?: number;
		/** Ends the watch under way and answers with everything it recorded. */
		watch?: { end: () => string };
	};
	const passwords = (world.passwords ??= new WeakSet());
	const inViewport = ({ left, top, right, bottom }: DOMRect) =>
		right > left &&
		bottom > top &&
		right > 0 &&
		bottom > 0 &&
		left < innerWidth &&
		top < innerHeight;
	/**
	 * The page and its open shadow roots. `visible` gets the elements with a part
	 * in the visible page. Any element can be there, whatever it is in, so all
	 * are asked for their place; what takes longer is asked of these only.
	 */
	function allRoots(visible?: Element[]) {
		const roots: Array<Document | ShadowRoot> = [document];
		for (const root of roots) {
			for (const node of root.querySelectorAll("input[type=password]"))
				passwords.add(node);
			for (const node of root.querySelectorAll("*")) {
				if (node.shadowRoot) roots.push(node.shadowRoot);
				if (visible && inViewport(node.getBoundingClientRect()))
					visible.push(node);
			}
		}
		return roots;
	}
	// A watch looks for them itself, each time.
	const roots = request.kind.startsWith("watch") ? [] : allRoots();
	if (request.kind === "fields") {
		// The debugger also finds the fields of templates.
		const all: Array<Document | DocumentFragment> = [...roots];
		let found = 0;
		for (const root of all) {
			found += root.querySelectorAll(`input,textarea,select,${FRAMES}`).length;
			for (const node of root.querySelectorAll("template"))
				all.push(node.content);
		}
		return found;
	}
	const ids = (world.ids ??= new WeakMap());
	/** An element's number, which stays with it. */
	function idOf(node: Element) {
		let id = ids.get(node);
		if (id === undefined) {
			id = world.lastId = (world.lastId ?? 0) + 1;
			ids.set(node, id);
		}
		return id;
	}
	const isField = (
		node: Element | null | undefined,
	): node is HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement =>
		node instanceof HTMLInputElement ||
		node instanceof HTMLTextAreaElement ||
		node instanceof HTMLSelectElement;
	const plain = (text: string | null | undefined | false) =>
		(text || "").replace(/\s+/g, " ").trim();
	const about = () => ({
		title: plain(document.title).slice(0, 300),
		url: location.href,
	});
	const areaOf = (node: Element): AskArea => {
		const { x, y, width, height } = node.getBoundingClientRect();
		return { x, y, width, height };
	};

	/**
	 * The text as it reads on the page, with headings, lists and table cells.
	 * With `spans`, only the start of each element in it is read, and where that
	 * is in the text is put there. `leading` holds every element on the way to
	 * them. The rest of a long page is passed over.
	 */
	function readAll(
		start: Node,
		range?: Range,
		spans?: Map<Element, [start: number, end: number, cut: boolean] | null>,
		leading?: Set<Node>,
	) {
		/** Where the text and the count of elements were for the innermost one. */
		let from = 0;
		let readBefore = 0;
		let read = 0;
		const gaps: number[] = [];
		const parts: string[] = [];
		let length = 0;
		const add = (value: string) => {
			if (value) parts.push(value);
			length += value.length;
		};
		const last = () => parts.at(-1)?.at(-1);
		const line = () => {
			while (last() === " ") {
				const part = parts.pop()!;
				const kept = part.replace(/ +$/, "");
				length -= part.length;
				add(kept);
			}
			if (length && last() !== "\n") add("\n");
		};
		function visit(node: Node) {
			if (
				length - from > MAX_CHARS ||
				(spans && read - readBefore > MAX_READ)
			) {
				if (gaps.at(-1) !== length) gaps.push(length);
				if (!leading?.has(node)) return;
			}
			if (node instanceof Text) {
				if (range && !range.intersectsNode(node)) return;
				const parent = node.parentElement;
				const style = parent && getComputedStyle(parent);
				if (style?.visibility !== "visible") return;
				let value = node.data;
				if (range?.endContainer === node)
					value = value.slice(0, range.endOffset);
				if (range?.startContainer === node)
					value = value.slice(range.startOffset);
				if (!style.whiteSpace.startsWith("pre"))
					value = value.replace(/\s+/g, " ");
				if (!length || /\s/.test(last()!)) value = value.replace(/^ +/, "");
				return add(value);
			}
			if (!(node instanceof Element)) {
				for (const child of node.childNodes) visit(child);
				return;
			}
			if (range && !range.intersectsNode(node)) return;
			if (
				isField(node) ||
				node.matches(
					`script,style,noscript,template,datalist,desc,defs,metadata,svg title,${FRAMES}`,
				)
			)
				return;
			if (node.localName === "br") return add("\n");
			read++;
			const style = getComputedStyle(node);
			if (
				style.display === "none" ||
				style.getPropertyValue("-webkit-text-security") !== "none"
			)
				return;
			if (node instanceof HTMLImageElement) {
				const before = length;
				if (plain(node.alt)) add(`[Image: ${plain(node.alt)}]`);
				if (spans?.has(node)) spans.set(node, [before, length, false]);
				return;
			}
			const cell = style.display === "table-cell";
			const block = !cell && !/^(inline|contents|ruby)/.test(style.display);
			if (block) line();
			const own = spans?.has(node);
			const outer = [from, readBefore] as const;
			const gap = gaps.length;
			if (own) [from, readBefore] = [length, read];
			if (/^h[1-6]$/.test(node.localName)) {
				if (length) add("\n");
				add("## ");
			} else if (style.display === "list-item") add("- ");
			const children: Iterable<Node> =
				node.shadowRoot?.childNodes ??
				(node instanceof HTMLSlotElement && node.assignedNodes().length
					? node.assignedNodes()
					: node instanceof HTMLDetailsElement && !node.open
						? node.querySelectorAll(":scope > summary")
						: node.childNodes);
			for (const child of children) visit(child);
			// What was read after a gap belongs to the elements in there.
			if (own) spans!.set(node, [from, gaps[gap] ?? length, gap < gaps.length]);
			[from, readBefore] = outer;
			if (cell) add(" | ");
			else if (block) line();
		}
		visit(start);
		return parts.join("");
	}
	const tidy = (text: string) => ({
		text: text
			.replace(/( \| )+$/gm, "")
			.replace(/\n{3,}/g, "\n\n")
			.trim()
			.slice(0, MAX_CHARS),
		cut: text.length > MAX_CHARS,
	});
	const readable = (start: Node, range?: Range) => tidy(readAll(start, range));

	if (request.kind === "page") {
		const { text, cut } = readable(document.body ?? document);
		return { ...about(), text, cut };
	}
	if (request.kind === "selection") {
		let active = document.activeElement;
		while (active?.shadowRoot?.activeElement)
			active = active.shadowRoot.activeElement;
		if (isField(active) && !(active instanceof HTMLSelectElement)) {
			const { selectionStart, selectionEnd } = active;
			if (selectionStart !== null && selectionStart !== selectionEnd)
				return isSecret(active, passwords)
					? { refused: "Password, code and card fields are left out." }
					: {
							...about(),
							text: active.value.slice(selectionStart, selectionEnd!),
							cut: false,
						};
		}
		const selection = getSelection();
		const range =
			selection?.rangeCount && !selection.isCollapsed
				? selection.getRangeAt(0)
				: null;
		const taken = range && readable(range.commonAncestorContainer, range);
		return taken?.text
			? { ...about(), ...taken }
			: { refused: "Select some text in the page first." };
	}
	const hiddenAreas = (roots: Array<Document | ShadowRoot>) =>
		roots.flatMap((root) =>
			Array.from(root.querySelectorAll(`input,textarea,select,${FRAMES}`))
				.map((node) => ({ node, area: areaOf(node) }))
				.filter(
					({ node, area: { width, height } }) =>
						width && height && (!isField(node) || isSecret(node, passwords)),
				)
				.map(({ node, area }) => ({ ...area, id: idOf(node) })),
		);
	if (request.kind === "look")
		return {
			width: innerWidth,
			height: innerHeight,
			hidden: hiddenAreas(roots).map(({ id: _, ...area }) => area),
			picked: world.picked?.isConnected ? areaOf(world.picked) : null,
		};

	function elementUnder(x: number, y: number) {
		let found = document.elementFromPoint(x, y);
		while (found?.shadowRoot) {
			const inner = found.shadowRoot.elementFromPoint(x, y);
			if (!inner || inner === found) break;
			found = inner;
		}
		// A shape inside an icon says less than the icon.
		return found?.closest("svg") ?? found;
	}

	/** Its place among the elements of its name there, or 0 if it is alone. */
	function placeOf(element: Element, places: Map<Element, number>) {
		const known = places.get(element);
		if (known !== undefined) return known;
		const alike = new Map<string, Element[]>();
		for (const node of element.parentElement?.children ?? []) {
			const { localName } = node;
			const others = alike.get(localName);
			if (others) others.push(node);
			else alike.set(localName, [node]);
		}
		for (const nodes of alike.values())
			for (const [index, node] of nodes.entries())
				places.set(node, nodes.length > 1 ? index + 1 : 0);
		return places.get(element) ?? 0;
	}
	/** `known` holds what earlier calls found, while the page stays the same. */
	function selectorOf(
		element: Element,
		known = new Map<Element, string>(),
		places = new Map<Element, number>(),
	): string {
		const before = known.get(element);
		if (before !== undefined) return before;
		const root = element.getRootNode();
		const scope = root instanceof ShadowRoot ? root : document;
		const id = element.id && `#${CSS.escape(element.id)}`;
		let own = id;
		const unique = id && scope.querySelectorAll(id).length === 1;
		const { localName, parentElement } = element;
		if (!unique) {
			const place = placeOf(element, places);
			own = `${CSS.escape(localName)}${place ? `:nth-of-type(${place})` : ""}`;
		}
		const selector =
			!unique && parentElement
				? `${selectorOf(parentElement, known, places)} > ${own}`
				: root instanceof ShadowRoot
					? `${selectorOf(root.host, known, places)} >>> ${own}`
					: own;
		known.set(element, selector);
		return selector;
	}
	function describe(
		node: Element,
		text: string,
		selectors?: Map<Element, string>,
		places?: Map<Element, number>,
	) {
		const secret = isField(node) && isSecret(node, passwords);
		const label = plain(
			node.getAttribute("aria-label") ||
				(isField(node) &&
					Array.from(node.labels ?? [], (item) => item.innerText).join(" ")) ||
				node.getAttribute("alt") ||
				node.getAttribute("placeholder") ||
				node.getAttribute("title") ||
				// A whole section is not named by its first words.
				(text.length <= 80 && text.replace(/^(## |- )/gm, "")),
		).slice(0, 80);
		const role = node.getAttribute("role");
		const kind =
			{
				a: "link",
				img: "image",
				svg: "icon",
				input: "field",
				textarea: "field",
				select: "list",
				p: "paragraph",
				iframe: "embedded page",
			}[node.localName] ??
			role ??
			(/^h[1-6]$/.test(node.localName) ? "heading" : node.localName);
		const style = getComputedStyle(node);
		const { width, height } = areaOf(node);
		return {
			name: label ? `${kind} “${label}”` : kind,
			selector: selectorOf(node, selectors, places).slice(0, 1000),
			details: [
				`HTML tag: ${node.localName}${role ? `, role ${role}` : ""}`,
				...(node instanceof HTMLAnchorElement && node.href
					? [`Link: ${node.href}`]
					: []),
				`Size: ${Math.round(width)} × ${Math.round(height)}`,
				`Style: ${style.fontSize} ${style.fontFamily.split(",")[0]}, weight ${style.fontWeight}, text ${style.color}, background ${style.backgroundColor}, padding ${style.padding}`,
				...(secret
					? [
							"This field takes a password, a code or card details. It is left out.",
						]
					: []),
			],
		};
	}

	/**
	 * Which element shows where in the visible page. Asking the browser takes
	 * long where thousands of elements lie in layers of their own. Such a page is
	 * asked about as many places as there is time for, and `pace` keeps how many,
	 * so that the same page gives the same answer again.
	 */
	function rowsNow(visible: Element[], pace: { places: number }) {
		const MOST_ASKING_MS = 1_000;
		// Between the edges of elements, one and the same element shows.
		const edges: Array<{ rect: DOMRect; step: number; node?: Element }> = [
			{ rect: new DOMRect(0, 0, innerWidth, innerHeight), step: 32 },
		];
		for (const node of visible) {
			if ((node.closest("svg") ?? node) !== node) continue;
			const rects = Array.from(node.getClientRects()).filter(inViewport);
			if (!rects.length) continue;
			const { borderRadius, clipPath, transform, visibility, pointerEvents } =
				getComputedStyle(node);
			const { b, c } = new DOMMatrix(transform === "none" ? "" : transform);
			// Round and turned elements do not fill their area.
			const shaped = borderRadius !== "0px" || clipPath !== "none" || b || c;
			const clickable = visibility === "visible" && pointerEvents !== "none";
			for (const rect of rects)
				edges.push({
					rect,
					step: shaped ? 8 : Infinity,
					node: clickable ? node : undefined,
				});
		}
		const linesOf = (from: number, to: number, step: number, end: number) => {
			const lines = [from, to];
			for (let at = from + step; at < to; at += step) lines.push(at);
			return lines.map((at) => Math.min(end, Math.max(0, Math.round(at))));
		};
		const sorted = (lines: number[]) =>
			[...new Set(lines)].sort((one, other) => one - other);
		const ys = sorted(
			edges.flatMap(({ rect, step }) =>
				linesOf(rect.top, rect.bottom, step, innerHeight),
			),
		);
		type Place = {
			x: number;
			y: number;
			to: number;
			size: number;
			/** The areas it is in, and the last element that has one of them. */
			within: string;
			last: Element | undefined;
			node?: Element | null;
		};
		const lines = ys.slice(1).map((to, index) => {
			const top = ys[index]!;
			const y = (top + to) / 2;
			const across = Array.from(edges.entries()).filter(
				([, { rect }]) => rect.top < to && rect.bottom > top,
			);
			const xs = sorted(
				across.flatMap(([, { rect, step }]) =>
					linesOf(rect.left, rect.right, step, innerWidth),
				),
			);
			const places = xs.slice(1).map((to_, index): Place => {
				const left = xs[index]!;
				const x = (left + to_) / 2;
				const holding = across.filter(
					([, { rect }]) =>
						rect.left < x && rect.right > x && rect.top < y && rect.bottom > y,
				);
				return {
					x,
					y,
					to: to_,
					size: (to_ - left) * (to - top),
					within: holding.map(([edge]) => edge).join(),
					last: holding.flatMap(([, { node }]) => node ?? []).at(-1),
				};
			});
			return { to, places };
		});
		// Places in the same areas nearly always show the same element, so one of
		// each comes first, and large places before small ones.
		const all = lines
			.flatMap(({ places }) => places)
			.sort((one, other) => other.size - one.size);
		const firsts = new Map<string, Place>();
		for (const place of all)
			if (!firsts.has(place.within)) firsts.set(place.within, place);
		const asked = new Map<string, Place[]>();
		const end = performance.now() + MOST_ASKING_MS;
		let count = 0;
		for (const place of new Set([...firsts.values(), ...all])) {
			if (pace.places === Infinity && performance.now() > end)
				pace.places = count;
			if (count >= pace.places) break;
			count++;
			place.node = elementUnder(place.x, place.y);
			const alike = asked.get(place.within);
			if (alike) alike.push(place);
			else asked.set(place.within, [place]);
		}
		/** What the nearest place in the same areas shows, for one not asked. */
		function likely({ x, y, within, last }: Place) {
			const far = (place: Place) => Math.hypot(place.x - x, place.y - y);
			const alike = asked.get(within);
			return alike
				? alike.reduce((one, other) => (far(other) < far(one) ? other : one))
						.node
				: last;
		}
		const rows: AskRecord["rows"] = [];
		const shown = new Set<Element>();
		for (const { to, places } of lines) {
			const cells: AskRecord["rows"][number]["cells"] = [];
			for (const place of places) {
				const node = place.node === undefined ? likely(place) : place.node;
				if (node) shown.add(node);
				const id = node ? idOf(node) : 0;
				const previous = cells.at(-1);
				if (previous?.[1] === id) previous[0] = place.to;
				else cells.push([place.to, id]);
			}
			const previous = rows.at(-1);
			if (JSON.stringify(previous?.cells) === JSON.stringify(cells))
				previous!.to = to;
			else rows.push({ to, cells });
		}
		return { rows, shown };
	}
	/** Everything a click in a picture of the page could ask for. */
	function recordNow(
		roots: Array<Document | ShadowRoot>,
		visible: Element[],
		pace: { places: number },
	): AskRecord {
		const { rows, shown } = rowsNow(visible, pace);
		const leading = new Set<Node>();
		const parentOf = (node: Element) => {
			const above = node.parentNode;
			return above instanceof ShadowRoot ? above.host : above;
		};
		// What an element is in joins the set, and so gets its turn.
		for (const node of shown) {
			const parent = parentOf(node);
			if (parent instanceof Element) shown.add(parent);
			// The text goes by where an element shows: in a slot, if it has one.
			let next: Element | null = node;
			while (next && !leading.has(next)) {
				leading.add(next);
				const above: Node | null = next.assignedSlot ?? parentOf(next);
				next = above instanceof Element ? above : null;
			}
		}
		const spans: NonNullable<Parameters<typeof readAll>[2]> = new Map(
			Array.from(shown, (node) => [node, null]),
		);
		const all = readAll(document.documentElement, undefined, spans, leading);
		const selectors = new Map<Element, string>();
		const places = new Map<Element, number>();
		const texts = new Map<string, number>();
		const elements: AskRecord["elements"] = {};
		for (const node of shown) {
			const parent = parentOf(node);
			const [from, to, more] = spans.get(node) ?? [0, 0, false];
			const { text, cut } = tidy(all.slice(from, to));
			if (!texts.has(text)) texts.set(text, texts.size);
			elements[idOf(node)] = {
				parent: parent instanceof Element ? idOf(parent) : 0,
				area: areaOf(node),
				...describe(node, text, selectors, places),
				text: texts.get(text)!,
				cut: cut || more,
			};
		}
		return {
			...about(),
			width: innerWidth,
			height: innerHeight,
			hidden: hiddenAreas(roots),
			rows,
			elements,
			texts: [...texts.keys()],
		};
	}
	/**
	 * Records the page now and whenever it changes until `end`, so that what a
	 * picture taken meanwhile shows is among the records.
	 */
	function watch() {
		const MOST_MS = 400;
		const MOST_RECORDED = 2_000_000;
		const records = new Set<string>();
		const pace = { places: Infinity };
		let recorded = 0;
		let spent = 0;
		let changed = true;
		let looks = "";
		/** What can change without a change to the page's elements. */
		const looksNow = (visible: Element[]) =>
			JSON.stringify([
				innerWidth,
				innerHeight,
				visible.map((node) => {
					const style = getComputedStyle(node);
					return [
						idOf(node),
						node.getBoundingClientRect(),
						style.zIndex,
						style.position,
						style.visibility,
						style.pointerEvents,
						style.opacity,
						style.clipPath,
						style.color,
						style.backgroundColor,
					];
				}),
			]);
		function look() {
			const start = performance.now();
			const visible: Element[] = [];
			const roots = allRoots(visible);
			for (const root of roots)
				observer.observe(root, {
					subtree: true,
					childList: true,
					attributes: true,
					characterData: true,
				});
			const now = looksNow(visible);
			if (changed || now !== looks) {
				const record = JSON.stringify(recordNow(roots, visible, pace));
				if (!records.has(record)) recorded += record.length;
				records.add(record);
			}
			looks = now;
			changed = false;
			spent += performance.now() - start;
		}
		/** The page has to go on, so a busy one is not recorded every time. */
		function lookAgain() {
			if (spent < MOST_MS && recorded < MOST_RECORDED) look();
		}
		const observer = new MutationObserver(() => {
			changed = true;
			lookAgain();
		});
		let next = requestAnimationFrame(function onFrame() {
			next = requestAnimationFrame(onFrame);
			lookAgain();
		});
		function stop() {
			clearTimeout(timer);
			cancelAnimationFrame(next);
			observer.disconnect();
			world.watch = undefined;
		}
		// Nobody may be there any more to end it.
		const timer = setTimeout(stop, 20_000);
		look();
		return {
			end() {
				changed ||= observer.takeRecords().length > 0;
				look();
				stop();
				return `[${[...records].join()}]`;
			},
		};
	}
	if (request.kind === "watch") {
		world.watch?.end();
		world.watch = watch();
		return null;
	}
	if (request.kind === "watched") return world.watch?.end() ?? null;

	if (!("x" in request)) return null;
	const node = elementUnder(request.x * innerWidth, request.y * innerWidth);
	if (!node) return null;
	if (request.kind === "at") return areaOf(node);
	world.picked = node;
	const { text, cut } = readable(node);
	return { ...about(), ...describe(node, text), text, cut };
}

/** The page's own frame keeps its id, so it is asked for once. */
const frames = new WeakMap<PageSend, string>();
async function askWorld(send: PageSend): Promise<number> {
	const known = frames.get(send);
	const frameId = known ?? (await send("Page.getFrameTree")).frameTree.frame.id;
	frames.set(send, frameId);
	try {
		const world = await send("Page.createIsolatedWorld", {
			frameId,
			worldName: "tedix-ask",
		});
		return world.executionContextId;
	} catch (error) {
		frames.delete(send);
		if (known === undefined) throw error;
		return askWorld(send);
	}
}
async function ask<T>(send: PageSend, request: AskRequest): Promise<T> {
	const contextId = await askWorld(send);
	const { result, exceptionDetails } = await send("Runtime.evaluate", {
		contextId,
		expression: `(${readForAsk.toString()})(${JSON.stringify(request)},${isSecretField.toString()})`,
		returnByValue: true,
	});
	if (exceptionDetails) throw new Error("The page could not be read");
	return result.value;
}

const FIELD_TAGS =
	"input textarea select iframe frame object embed fencedframe".split(" ");
/** Runs in the page: where those of `nodes` are that a closed root holds. */
function areasInClosedRoots(...nodes: Node[]) {
	return nodes.flatMap((node) => {
		// Embedded pages are covered whole, so what is in them is passed over.
		if (!(node instanceof Element) || node.ownerDocument !== document)
			return [];
		let root = node.getRootNode();
		while (root instanceof ShadowRoot && root.mode !== "closed")
			root = root.host.getRootNode();
		if (!(root instanceof ShadowRoot)) return [];
		const { x, y, width, height } = node.getBoundingClientRect();
		return [{ x, y, width, height }];
	});
}
/**
 * Fields in closed shadow roots, which a script world cannot see. The debugger
 * looks for them itself: a large page's whole tree takes too long to send.
 */
export async function closedFields(send: PageSend): Promise<AskArea[]> {
	for (let attempt = 1; ; attempt++) {
		try {
			const [, seen, ...searches] = await Promise.all([
				// A search needs the document to have been asked for.
				send("DOM.getDocument", { depth: 0 }),
				ask<number>(send, { kind: "fields" }),
				...FIELD_TAGS.map(
					(tag): Promise<{ searchId: string; resultCount: number }> =>
						send("DOM.performSearch", { query: `<${tag}>` }),
				),
			]);
			const found = searches.reduce((sum, item) => sum + item.resultCount, 0);
			// The page's own scripts could have found all of them.
			if (found === seen) return [];
			const contextId = await askWorld(send);
			const results = await Promise.all(
				searches
					.filter(({ resultCount }) => resultCount)
					.map(({ searchId, resultCount }) =>
						send("DOM.getSearchResults", {
							searchId,
							fromIndex: 0,
							toIndex: resultCount,
						}),
					),
			);
			let gone = 0;
			const resolved = await Promise.all(
				results
					.flatMap(({ nodeIds }): number[] => nodeIds)
					.map((nodeId) =>
						send("DOM.resolveNode", {
							nodeId,
							executionContextId: contextId,
						}).catch(() => void gone++),
					),
			);
			// It left the page meanwhile, or is in no page at all.
			if (gone && attempt < 3) continue;
			const { result, exceptionDetails } = await send(
				"Runtime.callFunctionOn",
				{
					executionContextId: contextId,
					functionDeclaration: areasInClosedRoots.toString(),
					arguments: resolved.flatMap((node) =>
						node?.object.objectId ? [{ objectId: node.object.objectId }] : [],
					),
					returnByValue: true,
				},
			);
			if (exceptionDetails) throw new Error("The page could not be read");
			return result.value;
		} catch (error) {
			// Somebody else asked for the document, which ends a search.
			if (attempt >= 3) throw error;
		}
	}
}

/** An address without what could sign somebody in, such as a reset link's key. */
export function shownAddress(value: string) {
	const url = URL.parse(value);
	if (!url) return "";
	const secret =
		/(^|[_.-])(access|auth|code|jwt|key|apikey|otp|passw(or)?d|pwd|secret|session(id)?|sid|sig|signature|ticket|token)$/i;
	const clean = (params: URLSearchParams) => {
		let found = false;
		for (const name of new Set(params.keys()))
			if (secret.test(name.replace(/([a-z])([A-Z])/g, "$1_$2"))) {
				params.set(name, "left-out");
				found = true;
			}
		return found;
	};
	url.username = url.password = "";
	clean(url.searchParams);
	const fragment = new URLSearchParams(url.hash.slice(1));
	if (clean(fragment)) url.hash = fragment.toString();
	return url.href.slice(0, 2000);
}

function fileName(kind: string, about: string, extension: string) {
	const words = oneLine(about.replace(/[\p{Cc}\\/:*?"<>|“”]+/gu, " "));
	return `${kind}${words ? ` - ${[...words].slice(0, 60).join("").trim()}` : ""}.${extension}`;
}
const FROM = "Added by the person from their browser tab.";
const LEFT_OUT =
	"The text leaves out what is typed in fields and pages embedded from elsewhere.";
function markdown(
	heading: string,
	{ url, text, cut }: PageText,
	more: string[] = [],
) {
	return [
		`# ${oneLine(heading)}`,
		"",
		`Address: ${shownAddress(url)}`,
		...more,
		"",
		text || "This has no text of its own.",
		...(cut ? ["", "The text goes on; only its start is here."] : []),
	].join("\n");
}

/** The page's text or the person's selection as a file, or why there is none. */
export async function askAbout(
	send: PageSend,
	kind: AskKind,
): Promise<AskFile[] | string> {
	const taken = await ask<PageText | AskRefusal>(send, { kind });
	if ("refused" in taken) return taken.refused;
	const name = taken.title || (URL.parse(taken.url)?.host ?? "");
	const selected = kind === "selection";
	return [
		{
			name: fileName(selected ? "Selection" : "Page", name, "md"),
			type: "text/markdown",
			text: markdown(selected ? `Selected on ${name}` : name, taken, [
				selected ? FROM : `${FROM} ${LEFT_OUT}`,
			]),
		},
	];
}

/** The element at this place, to outline it before the person clicks. */
export const elementAt = (send: PageSend, point: AskPoint) =>
	ask<AskArea | null>(send, { kind: "at", ...point });

/** The page's size and everything a picture of it must leave out. */
export async function lookForAsk(send: PageSend) {
	const look = await ask<AskLook>(send, { kind: "look" });
	look.hidden.push(...(await closedFields(send)));
	return look;
}

/** The element with a little of its surroundings, within the visible page. */
function around(
	area: AskArea,
	{ width, height }: Pick<AskLook, "width" | "height">,
): AskArea | null {
	const margin = 16;
	const x = Math.max(0, area.x - margin);
	const y = Math.max(0, area.y - margin);
	const right = Math.min(width, area.x + area.width + margin);
	const bottom = Math.min(height, area.y + area.height + margin);
	return right > x && bottom > y
		? { x, y, width: right - x, height: bottom - y }
		: null;
}

type Shoot = (look: AskLook, area: AskArea) => Promise<string | undefined>;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const NOTHING_THERE = "Nothing is there. Click something in the page.";
const CHANGING =
	"This part of the page was changing while its picture was taken, so the text can be a moment older or newer than the picture.";

const elementText = (element: PickedElement, more: string[] = []): AskFile => ({
	name: fileName("Element", element.name, "md"),
	type: "text/markdown",
	text: markdown(`Clicked on ${element.title}: ${element.name}`, element, [
		...element.details,
		`Selector: ${element.selector}`,
		`${FROM} ${LEFT_OUT}`,
		...more,
	]),
});
const elementPicture = (element: PickedElement, base64: string): AskFile => ({
	name: fileName("Element", element.name, "jpg"),
	type: "image/jpeg",
	base64,
});

/**
 * The element the person clicked in the page itself, as a file and a small
 * picture. `shoot` takes the picture, blacks out `look.hidden` and cuts it to
 * the area it is given.
 */
export async function pickElement(
	send: PageSend,
	point: AskPoint,
	shoot: Shoot,
): Promise<AskFile[] | string> {
	const element = await ask<PickedElement | null>(send, {
		kind: "pick",
		...point,
	});
	if (!element) return NOTHING_THERE;
	const files = [elementText(element)];
	for (let attempt = 0; attempt < 4; attempt++) {
		const before = await lookForAsk(send);
		const area = before.picked && around(before.picked, before);
		if (!area) break;
		const base64 = await shoot(before, area);
		// What moved meanwhile may be somewhere else in the picture.
		if (JSON.stringify(before) !== JSON.stringify(await lookForAsk(send))) {
			await pause(200);
			continue;
		}
		if (base64) files.push(elementPicture(element, base64));
		break;
	}
	return files;
}

/** The smallest area around all of these. */
function join(areas: AskArea[]): AskArea {
	const x = Math.min(...areas.map((area) => area.x));
	const y = Math.min(...areas.map((area) => area.y));
	return {
		x,
		y,
		width: Math.max(...areas.map((area) => area.x + area.width)) - x,
		height: Math.max(...areas.map((area) => area.y + area.height)) - y,
	};
}

/** A picture of the page and what it shows, whatever the page does next. */
export type AskStill = {
	picture: string;
	width: number;
	height: number;
	/** Where the element at this place is in the picture. */
	outline: (point: AskPoint) => AskArea | null;
	/** That element as a file and a small picture, or why there is none. */
	pick: (point: AskPoint) => Promise<AskFile[] | string>;
};

/**
 * Takes a still of the page for the person to click in. The page keeps running,
 * so what is at a place now can differ from what they see. A click is therefore
 * answered only from what was recorded together with the picture. The record
 * stays with the picture on the person's device.
 */
export async function takeStill(
	send: PageSend,
	/** Takes the picture of the visible page. */
	takePicture: () => Promise<string>,
	/** Blacks out `look.hidden` in the picture and cuts it to the area. */
	cutOut: (
		picture: string,
		look: Omit<AskLook, "picked">,
		area: AskArea,
	) => Promise<string | undefined>,
): Promise<AskStill> {
	const start = Date.now();
	for (let attempt = 1; ; attempt++) {
		try {
			await ask(send, { kind: "watch" });
			const [before, picture] = await Promise.all([
				closedFields(send),
				takePicture(),
			]);
			const [after, watched] = await Promise.all([
				closedFields(send),
				ask<string | null>(send, { kind: "watched" }),
			]);
			const records = JSON.parse(watched ?? "[]") as AskRecord[];
			const [first] = records;
			if (
				first &&
				records.every(
					({ width, height }) =>
						width === first.width && height === first.height,
				) &&
				// A page that never keeps still is taken as it is.
				(records.length === 1 || attempt >= 3 || Date.now() - start > 2_000)
			)
				return stillOf(
					picture,
					records,
					before.length === after.length
						? before.map((area, index) => join([area, after[index]!]))
						: [...before, ...after],
					cutOut,
				);
		} catch (error) {
			// The page went to another address meanwhile, or does not answer.
			if (Date.now() - start > 6_000) throw error;
		}
		if (Date.now() - start > 12_000)
			throw new Error("The page did not hold still");
		await pause(100);
	}
}

function stillOf(
	picture: string,
	records: AskRecord[],
	closed: AskArea[],
	cutOut: Parameters<typeof takeStill>[2],
): AskStill {
	const { width, height } = records[0]!;
	const hidden = new Map<number, AskArea>();
	for (const { id, ...area } of records.flatMap((record) => record.hidden))
		hidden.set(id, join([area, hidden.get(id) ?? area]));
	/** An element and everything it is in, from the inside out. */
	function chain({ elements }: AskRecord, id: number) {
		const found: number[] = [];
		for (let step = id; step; step = elements[step]!.parent) found.push(step);
		return found;
	}
	/** Where this element, with what is in it, shows in the visible page. */
	const shownArea = (record: AskRecord, id: number) =>
		record.rows.flatMap(({ to, cells }, row) => {
			const y = record.rows[row - 1]?.to ?? 0;
			return cells.flatMap(([end, shown], cell) => {
				const x = cells[cell - 1]?.[0] ?? 0;
				return chain(record, shown).includes(id)
					? [{ x, y, width: end - x, height: to - y }]
					: [];
			});
		});
	/**
	 * The element at this place. Where the page changed while the picture was
	 * taken, it is the innermost one that was there all the time, so it holds
	 * whichever the picture shows.
	 */
	function elementAtPlace(point: AskPoint) {
		const x = point.x * width;
		const y = point.y * width;
		const [first, ...others] = records.map((record) => {
			const { rows } = record;
			const row = rows.find(({ to }) => y < to) ?? rows.at(-1);
			const cell = row?.cells.find(([to]) => x < to) ?? row?.cells.at(-1);
			return chain(record, cell?.[1] ?? 0);
		});
		const id = first?.find((id) => others.every((found) => found.includes(id)));
		if (id === undefined) return null;
		const moments = records.map((record) => {
			const element = record.elements[id]!;
			return { ...record, ...element, text: record.texts[element.text]! };
		});
		const box = join(moments.map(({ area }) => area));
		const inBox =
			x >= box.x &&
			y >= box.y &&
			x <= box.x + box.width &&
			y <= box.y + box.height;
		// The page's background and long text show outside their element's box.
		const area = inBox
			? box
			: join(records.flatMap((record) => shownArea(record, id)));
		return { moments, area };
	}
	return {
		picture,
		width,
		height,
		outline: (point) => elementAtPlace(point)?.area ?? null,
		async pick(point) {
			const found = elementAtPlace(point);
			if (!found) return NOTHING_THERE;
			const element = found.moments.at(-1)!;
			const says = found.moments.map(({ url, name, text, details }) =>
				JSON.stringify([url, name, text, details]),
			);
			const files = [
				elementText(element, new Set(says).size > 1 ? [CHANGING] : []),
			];
			const look = { width, height, hidden: [...hidden.values(), ...closed] };
			const area = around(found.area, look);
			const base64 = area && (await cutOut(picture, look, area));
			if (base64) files.push(elementPicture(element, base64));
			return files;
		},
	};
}
