type PersonTab = {
	key: number;
	title: string;
	origin: string;
	loading: boolean;
	recording: boolean;
};
type DockRectangle = {
	x: number;
	y: number;
	width: number;
	height: number;
	/** Something in the page, such as a dialog, lies over it. */
	covered: boolean;
};

/**
 * Runs in an isolated world of the OS document. There is no preload, IPC API
 * or callable browser capability in the OS page. Only real input on the
 * panel controls can queue a tab action. The guest is a different renderer.
 */
export function readBrowserDock(
	live: boolean,
	/** A tab that a tedi opened is being recorded. */
	recording: boolean,
	selected: number | null,
	tabs: PersonTab[],
	cramped: boolean,
	/** Person tabs in their own window; the open chat matters to them too. */
	floating: boolean,
) {
	const world = globalThis as typeof globalThis & {
		browserDockActions?: string[];
	};
	if (!world.browserDockActions) {
		const actions: string[] = [];
		world.browserDockActions = actions;
		function collect(event: Event) {
			if (!event.isTrusted || !(event.target instanceof Element)) return;
			const control = event.target.closest(
				"[data-tedix-person-browser-action]",
			);
			if (!control || control.matches(":disabled,[aria-disabled=true]")) return;
			const action = control.getAttribute("data-tedix-person-browser-action");
			if (action && actions.length < 16) actions.push(action);
		}
		window.addEventListener("click", collect, true);
		window.addEventListener(
			"keydown",
			(event) => {
				// Base UI menu items handle keyboard activation themselves.
				if (
					!event.repeat &&
					(event.key === "Enter" || event.key === " ") &&
					event.target instanceof Element &&
					event.target.matches('[role="menuitem"]')
				)
					collect(event);
			},
			true,
		);
	}
	const root = document.documentElement;
	const agentTab = live ? (recording ? "recording" : "") : null;
	if (root.getAttribute("data-tedix-desktop-browser") !== agentTab) {
		root.toggleAttribute("data-tedix-desktop-browser", live);
		if (live) root.setAttribute("data-tedix-desktop-browser", agentTab!);
	}
	const snapshot = JSON.stringify({ selected, tabs, cramped, floating });
	if (root.getAttribute("data-tedix-person-browser") !== snapshot)
		root.setAttribute("data-tedix-person-browser", snapshot);

	function rectangle(selector: string): DockRectangle | null {
		const el = document.querySelector(selector);
		if (!el?.checkVisibility() || document.visibilityState !== "visible")
			return null;
		const { x, y, width, height } = el.getBoundingClientRect();
		const covered =
			!el.contains(document.elementFromPoint(x + width / 2, y + height / 2)) ||
			!el.contains(document.elementFromPoint(x + width / 2, y + 8));
		return { x, y, width, height, covered };
	}
	return {
		agentSlot: live ? rectangle("[data-tedix-desktop-browser-slot]") : null,
		personSlot:
			selected === null ||
			document.querySelector(
				'[role="menu"] [data-tedix-person-browser-action="default"]',
			)
				? null
				: rectangle(`[data-tedix-person-browser-slot="${selected}"]`),
		actions: world.browserDockActions.splice(0),
	};
}

/** The workspace on screen, which a tab's downloads can be saved to. */
export function readBrowserWorkspace() {
	const found = new Set(
		Array.from(
			document.querySelectorAll("[data-tedix-person-browser-workspace]"),
			(node) => node.getAttribute("data-tedix-person-browser-workspace")!,
		),
	);
	const [id] = found;
	return found.size === 1 && /^[0-9a-f-]{36}$/.test(id!) ? id! : null;
}

/**
 * Hands files to the message the person is writing in the OS page. The page
 * answers at once; one without an open message box, or an older one, does not.
 */
export function offerToChat(files: string) {
	const root = document.documentElement;
	root.removeAttribute("data-tedix-browser-ask");
	document.dispatchEvent(
		new CustomEvent("tedix-browser-ask", { detail: files }),
	);
	const answer = root.getAttribute("data-tedix-browser-ask");
	root.removeAttribute("data-tedix-browser-ask");
	return answer === "added" || answer === "full" ? answer : "none";
}

/**
 * The open chat a tab can be shared with, as the OS page names it. "none" is an
 * open chat without a tedi to share with; null names no chat.
 */
export function readBrowserChat() {
	// Two names would leave open which chat the person means.
	const chats = document.querySelectorAll("[data-tedix-person-browser-chat]");
	return chats.length === 1
		? chats[0]!.getAttribute("data-tedix-person-browser-chat")!.slice(0, 2000)
		: null;
}
