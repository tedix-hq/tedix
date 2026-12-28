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
	/** The element the person clicked, where it is now, while it is still that. */
	picked: AskArea | null;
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
	| { kind: AskKind | "look" }
	| { kind: "frame"; id: string }
	| { kind: "at"; x: number; y: number }
	/** With `frame`, the element that frame showed at this place. */
	| { kind: "pick"; x: number; y: number; frame?: string };
/** Why there is nothing to take, in words for the person. */
type AskRefusal = { refused: string };
/** `changed`: it may yet turn out to be a clock or a counter. */
type AskStale = { stale: "gone" | "changed" };

/**
 * Runs in the page. Whether a field takes a password, a one-time code or card
 * details. `passwords` holds the password fields seen so far: a page can show
 * one as ordinary text.
 */
export function isSecretField(
	node: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement,
	passwords: WeakSet<Element>,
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
	| AskStale
	| AskLook
	| AskArea
	| boolean
	| null {
	const MAX_CHARS = 200_000;
	const FRAMES = "iframe,frame,object,embed,fencedframe";
	const world = globalThis as typeof globalThis & {
		passwords?: WeakSet<Element>;
		picked?: Element;
		ids?: WeakMap<Element, number>;
		lastId?: number;
		frame?: {
			id: string;
			url: string;
			size: string;
			parts: Map<number, Part>;
			/** Parts that changed since, as they were when that was noticed. */
			changed: Map<number, string>;
			/** Parts that changed again after that, such as a clock. */
			live: Set<number>;
		};
	};
	/** An element as it was at one moment. */
	type Part = AskArea & {
		/** The page's background, which is wherever nothing else is. */
		whole: boolean;
		shown: boolean;
		/** What decides which of two overlapping elements a click takes. */
		layer: string;
		clickable: boolean;
		/** What it says and shows itself, and which elements are in it. */
		own: string;
		children: number[];
	};
	const passwords = (world.passwords ??= new WeakSet());
	const roots: Array<Document | ShadowRoot> = [document];
	for (const root of roots)
		for (const node of root.querySelectorAll("*")) {
			if (node.shadowRoot) roots.push(node.shadowRoot);
			if (node.matches("input[type=password]")) passwords.add(node);
		}

	const ids = (world.ids ??= new WeakMap());
	function idOf(node: Element) {
		let id = ids.get(node);
		if (id === undefined) {
			id = world.lastId = (world.lastId ?? 0) + 1;
			ids.set(node, id);
		}
		return id;
	}
	/** Every element as it is now. Ids stay with their element. */
	function takeStock() {
		const parts = new Map<number, Part>();
		const nodes = new Map<number, Element>();
		// Backwards, so that what is in an element comes before it.
		for (const node of roots
			.flatMap((root) => Array.from(root.querySelectorAll("*")))
			.reverse()) {
			const id = idOf(node);
			const style = getComputedStyle(node);
			const { x, y, width, height } = node.getBoundingClientRect();
			const inside = [
				...(node.shadowRoot?.childNodes ?? []),
				...node.childNodes,
			];
			const children = inside.flatMap((child) =>
				child instanceof Element && parts.get(idOf(child))?.shown
					? [idOf(child)]
					: [],
			);
			nodes.set(id, node);
			parts.set(id, {
				x,
				y,
				width,
				height,
				whole: node === document.documentElement || node === document.body,
				shown:
					style.display === "contents" ||
					node.checkVisibility({
						opacityProperty: true,
						visibilityProperty: true,
					}),
				layer: `${style.zIndex} ${style.pointerEvents}`,
				// A click on a shape inside an icon takes the icon.
				clickable:
					style.pointerEvents !== "none" &&
					(node.closest("svg") ?? node) === node,
				own: JSON.stringify([
					...[
						"id",
						"href",
						"src",
						"alt",
						"title",
						"aria-label",
						"placeholder",
						"d",
					].map((name) => node.getAttribute(name)),
					node.matches("input[type=button],input[type=submit]") &&
						node.getAttribute("value"),
					node instanceof HTMLImageElement && node.currentSrc,
					style.backgroundImage,
					inside
						.map((child) => (child instanceof Text ? child.data : " "))
						.join("")
						.replace(/\s+/g, " "),
					children,
				]),
				children,
			});
		}
		return { parts, nodes };
	}
	if (request.kind === "frame") {
		world.frame = {
			id: request.id,
			url: location.href,
			size: `${innerWidth} ${innerHeight}`,
			parts: takeStock().parts,
			changed: new Map(),
			live: new Set(),
		};
		world.picked = undefined;
		return true;
	}
	/**
	 * Whether the element still says what it did in the frame. A part that keeps
	 * changing is a clock or a counter; one that changed once is something else.
	 */
	function saysTheSame(
		node: Element,
		{ parts, changed, live }: NonNullable<typeof world.frame>,
		now: Map<number, Part>,
	) {
		let same = true;
		const queue = [idOf(node)];
		for (const id of queue) {
			const was = parts.get(id);
			const is = now.get(id);
			// A new or lost element shows in the element it is in.
			if (!was || !is) continue;
			queue.push(...is.children);
			if (was.own === is.own || live.has(id)) continue;
			const first = changed.get(id);
			if (first === undefined) changed.set(id, is.own);
			if (first === undefined || first === is.own) same = false;
			else live.add(id);
		}
		return same;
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

	/** The text as it reads on the page, with headings, lists and table cells. */
	function readable(start: Node, range?: Range) {
		let text = "";
		const line = () => {
			text = text.replace(/ +$/, "");
			if (text && !text.endsWith("\n")) text += "\n";
		};
		function visit(node: Node) {
			if (text.length > MAX_CHARS) return;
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
				if (!text || /\s$/.test(text)) value = value.replace(/^ +/, "");
				text += value;
				return;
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
			if (node.localName === "br") return void (text += "\n");
			const style = getComputedStyle(node);
			if (
				style.display === "none" ||
				style.getPropertyValue("-webkit-text-security") !== "none"
			)
				return;
			if (node instanceof HTMLImageElement) {
				if (plain(node.alt)) text += `[Image: ${plain(node.alt)}]`;
				return;
			}
			const cell = style.display === "table-cell";
			const block = !cell && !/^(inline|contents|ruby)/.test(style.display);
			if (block) line();
			if (/^h[1-6]$/.test(node.localName)) {
				if (text) text += "\n";
				text += "## ";
			} else if (style.display === "list-item") text += "- ";
			const children: Iterable<Node> =
				node.shadowRoot?.childNodes ??
				(node instanceof HTMLSlotElement && node.assignedNodes().length
					? node.assignedNodes()
					: node instanceof HTMLDetailsElement && !node.open
						? node.querySelectorAll(":scope > summary")
						: node.childNodes);
			for (const child of children) visit(child);
			if (cell) text += " | ";
			else if (block) line();
		}
		visit(start);
		return {
			text: text
				.replace(/( \| )+$/gm, "")
				.replace(/\n{3,}/g, "\n\n")
				.trim()
				.slice(0, MAX_CHARS),
			cut: text.length > MAX_CHARS,
		};
	}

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
	if (request.kind === "look") {
		const hidden: AskArea[] = [];
		for (const root of roots)
			for (const node of root.querySelectorAll(
				`input,textarea,select,${FRAMES}`,
			)) {
				if (isField(node) && !isSecret(node, passwords)) continue;
				const area = areaOf(node);
				if (area.width && area.height) hidden.push(area);
			}
		return {
			width: innerWidth,
			height: innerHeight,
			hidden,
			picked:
				world.picked?.isConnected &&
				(!world.frame ||
					saysTheSame(world.picked, world.frame, takeStock().parts))
					? areaOf(world.picked)
					: null,
		};
	}

	if (!("x" in request)) return null;
	const x = request.x * innerWidth;
	const y = request.y * innerWidth;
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
	function isIn(node: Element, outer: Element) {
		let step: Node | null = node;
		while (step && step !== outer)
			step = step instanceof ShadowRoot ? step.host : step.parentNode;
		return step !== null;
	}
	/**
	 * The element the person saw at this place in the frame, also when it has
	 * moved since. What is there now can be something they never saw.
	 */
	function elementSeen(
		{ parts }: NonNullable<typeof world.frame>,
		now: ReturnType<typeof takeStock>,
	): Element | null {
		const covers = (part: Part, at: AskPoint) =>
			part.whole ||
			(at.x >= part.x &&
				at.y >= part.y &&
				at.x < part.x + part.width &&
				at.y < part.y + part.height);
		const current = elementUnder(x, y);
		const there: Array<{ node: Element; part: Part; at: AskPoint }> = [];
		for (const [id, was] of parts) {
			if (!was.shown || !was.clickable || !covers(was, { x, y })) continue;
			const node = now.nodes.get(id);
			const part = now.parts.get(id);
			if (!node || !part || part.layer !== was.layer) return null;
			// Something that blinks still takes the click.
			if (!part.shown && !(current && isIn(current, node))) return null;
			there.push({
				node,
				part,
				at: was.whole
					? { x, y }
					: {
							x: part.x + ((x - was.x) / was.width) * part.width,
							y: part.y + ((y - was.y) / was.height) * part.height,
						},
			});
		}
		// Text can reach outside its element, so its area may not cover the place.
		const was = current && parts.get(idOf(current));
		const part = current && now.parts.get(idOf(current));
		if (
			was &&
			part &&
			!there.some(({ node }) => node === current) &&
			was.shown === part.shown &&
			was.layer === part.layer &&
			was.x === part.x &&
			was.y === part.y &&
			was.width === part.width &&
			was.height === part.height
		)
			there.push({ node: current, part, at: { x, y } });
		const seen = there.filter(
			({ node, at }) =>
				elementUnder(at.x, at.y) === node &&
				// Whatever else was at this place is still behind it.
				there.every(
					(other) => covers(other.part, at) || isIn(node, other.node),
				),
		);
		const [innermost, another] = seen.filter(
			({ node }) =>
				!seen.some((other) => other.node !== node && isIn(other.node, node)),
		);
		return innermost && !another ? innermost.node : null;
	}

	let node: Element | null;
	if (request.kind === "pick" && request.frame) {
		const { frame } = world;
		if (
			frame?.id !== request.frame ||
			frame.url !== location.href ||
			frame.size !== `${innerWidth} ${innerHeight}`
		)
			return { stale: "gone" };
		const now = takeStock();
		node = elementSeen(frame, now);
		// Not even the page's background was, or is, there to click.
		if (!node && !elementUnder(x, y)) return null;
		if (!node) return { stale: "gone" };
		if (!saysTheSame(node, frame, now.parts)) return { stale: "changed" };
	} else {
		node = elementUnder(x, y);
		if (!node) return null;
		if (request.kind === "at") return areaOf(node);
		world.frame = undefined;
	}
	world.picked = node;

	function selectorOf(element: Element): string {
		const root = element.getRootNode();
		const scope = root instanceof ShadowRoot ? root : document;
		const unique = (selector: string) =>
			scope.querySelectorAll(selector).length === 1;
		const path: string[] = [];
		for (let step: Element | null = element; step; step = step.parentElement) {
			const id = step.id && `#${CSS.escape(step.id)}`;
			if (id && unique(id)) {
				path.unshift(id);
				break;
			}
			const { localName, parentElement } = step;
			const alike = Array.from(parentElement?.children ?? []).filter(
				(other) => other.localName === localName,
			);
			path.unshift(
				alike.length > 1
					? `${CSS.escape(localName)}:nth-of-type(${alike.indexOf(step) + 1})`
					: CSS.escape(localName),
			);
		}
		const own = path.join(" > ");
		return root instanceof ShadowRoot
			? `${selectorOf(root.host)} >>> ${own}`
			: own;
	}
	const secret = isField(node) && isSecret(node, passwords);
	const { text, cut } = readable(node);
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
		...about(),
		name: label ? `${kind} “${label}”` : kind,
		selector: selectorOf(node).slice(0, 1000),
		text,
		cut,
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

type DebuggerNode = {
	nodeName: string;
	backendNodeId: number;
	shadowRootType?: string;
	children?: DebuggerNode[];
	shadowRoots?: DebuggerNode[];
};
/** Fields in closed shadow roots, which a script world cannot see. */
export async function closedFields(send: PageSend): Promise<AskArea[]> {
	const { root } = (await send("DOM.getDocument", {
		depth: -1,
		pierce: true,
	})) as { root: DebuggerNode };
	const found: AskArea[] = [];
	const queue = [{ node: root, closed: false }];
	for (const { node, closed } of queue) {
		if (
			closed &&
			/^(INPUT|TEXTAREA|SELECT|IFRAME|FRAME|OBJECT|EMBED)$/.test(node.nodeName)
		) {
			const { object } = await send("DOM.resolveNode", {
				backendNodeId: node.backendNodeId,
			});
			const { result } = await send("Runtime.callFunctionOn", {
				objectId: object.objectId,
				functionDeclaration:
					"function () { const { x, y, width, height } = this.getBoundingClientRect(); return { x, y, width, height }; }",
				returnByValue: true,
			});
			found.push(result.value);
		}
		// Embedded pages are covered whole, so their documents are not followed.
		for (const child of node.children ?? [])
			queue.push({ node: child, closed });
		for (const shadow of node.shadowRoots ?? [])
			if (shadow.shadowRootType !== "user-agent")
				queue.push({
					node: shadow,
					closed: closed || shadow.shadowRootType === "closed",
				});
	}
	return found;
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

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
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

/**
 * Remembers what the page shows now, for a picture of it the person clicks in.
 * Give the answer to `pickElement`. What it remembers stays in the page.
 */
export async function rememberAskFrame(send: PageSend) {
	const id = crypto.randomUUID();
	await ask(send, { kind: "frame", id });
	return id;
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
function around(area: AskArea, { width, height }: AskLook): AskArea | null {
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
/** Long enough to see a clock that shows seconds tick again. */
const CLOCK_MS = 1_500;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The element the person clicked as a file and a small picture. `shoot` takes
 * the picture, blacks out `look.hidden` and cuts it to the area it is given.
 * With `frame`, it is the element that frame showed at this place, or null when
 * that is gone or says something else.
 */
export async function pickElement(
	send: PageSend,
	point: AskPoint,
	shoot: Shoot,
): Promise<AskFile[] | string>;
export async function pickElement(
	send: PageSend,
	point: AskPoint,
	shoot: Shoot,
	frame: string | undefined,
): Promise<AskFile[] | string | null>;
export async function pickElement(
	send: PageSend,
	point: AskPoint,
	shoot: Shoot,
	frame?: string,
): Promise<AskFile[] | string | null> {
	const until = Date.now() + CLOCK_MS;
	const read = () =>
		ask<PickedElement | AskStale | null>(send, {
			kind: "pick",
			...point,
			frame,
		});
	let element = await read();
	while (element && "stale" in element) {
		if (element.stale === "gone" || Date.now() > until) return null;
		await pause(100);
		element = await read();
	}
	if (!element) return "Nothing is there. Click something in the page.";
	const files: AskFile[] = [
		{
			name: fileName("Element", element.name, "md"),
			type: "text/markdown",
			text: markdown(`Clicked on ${element.title}: ${element.name}`, element, [
				...element.details,
				`Selector: ${element.selector}`,
				`${FROM} ${LEFT_OUT}`,
			]),
		},
	];
	for (let attempt = 0; attempt < 4; attempt++) {
		const before = await lookForAsk(send);
		if (!before.picked && frame) {
			// A clock that ticked for the first time ticks again.
			await pause(300);
			continue;
		}
		const area = before.picked && around(before.picked, before);
		if (!area) break;
		const base64 = await shoot(before, area);
		// What moved meanwhile may be somewhere else in the picture.
		if (JSON.stringify(before) !== JSON.stringify(await lookForAsk(send))) {
			await pause(200);
			continue;
		}
		if (base64)
			files.push({
				name: fileName("Element", element.name, "jpg"),
				type: "image/jpeg",
				base64,
			});
		break;
	}
	return files;
}
