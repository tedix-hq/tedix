type PersonTab = {
	key: number;
	title: string;
	origin: string;
	loading: boolean;
	recording: boolean;
	/** The site's icon as a small PNG. */
	icon: string | null;
	/** For a tedi's tab, only publish its label to the matching signed-in page. */
	account?: string;
	tedi?: true;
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
export function readBrowserDock({
	live,
	tabNumber,
	inChat,
	recording,
	selected,
	tabs,
	cramped,
	floating,
	account,
}: {
	live: boolean;
	/** Changes when a different Tedi tab comes to the front. */
	tabNumber?: number;
	/** The tab a tedi opened belongs to the chat on screen. */
	inChat: boolean;
	/** A tab that a tedi opened is being recorded. */
	recording: boolean;
	selected: number | null;
	tabs: PersonTab[];
	cramped: boolean;
	/** Tabs outside the panel; the open chat matters to them too. */
	floating: boolean;
	account?: string | null;
}) {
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
	root.toggleAttribute("data-tedix-desktop-browser-in-chat", live && inChat);
	const tabAttribute = "data-tedix-desktop-browser-tab";
	const tabValue = tabNumber?.toString() ?? null;
	if (root.getAttribute(tabAttribute) !== tabValue) {
		if (tabValue === null) root.removeAttribute(tabAttribute);
		else root.setAttribute(tabAttribute, tabValue);
	}
	const available = tabs
		.filter((tab) => !tab.account || tab.account === account)
		.map(({ account: _account, ...tab }) => tab);
	const selectedTab = available.some((tab) => tab.key === selected)
		? selected
		: null;
	const snapshot = JSON.stringify({
		selected: selectedTab,
		tabs: available,
		cramped,
		floating,
		pullRequests: true,
	});
	if (root.getAttribute("data-tedix-person-browser") !== snapshot)
		root.setAttribute("data-tedix-person-browser", snapshot);

	/** Chats behind the open one can stay in the page, so only a visible one counts. */
	function shown(selector: string) {
		if (document.visibilityState !== "visible") return;
		return [...document.querySelectorAll(selector)].find((el) =>
			el.checkVisibility({ visibilityProperty: true }),
		);
	}
	function rectangle(selector: string): DockRectangle | null {
		const el = shown(selector);
		if (!el) return null;
		const { x, y, width, height } = el.getBoundingClientRect();
		const covered =
			!el.contains(document.elementFromPoint(x + width / 2, y + height / 2)) ||
			!el.contains(document.elementFromPoint(x + width / 2, y + 8));
		return { x, y, width, height, covered };
	}
	/** The page of a mini player and the chat's own area, which it stays in. */
	function mini(kind: "agent" | "person") {
		const el = shown(`[data-tedix-browser-mini="${kind}"]`);
		const chat = el?.closest("[data-tedix-browser-area]");
		if (!el || !chat) return null;
		const { x, y, width, height } = el.getBoundingClientRect();
		// A menu or a dialog can lie over any part of it. The player's own
		// resize corners reach a little over the page.
		const player = el.closest("section") ?? el;
		const at = [0.02, 0.25, 0.5, 0.75, 0.98];
		const covered = at.some((across) =>
			at.some(
				(down) =>
					!player.contains(
						document.elementFromPoint(x + width * across, y + height * down),
					),
			),
		);
		const area = chat.getBoundingClientRect();
		return {
			x,
			y,
			width,
			height,
			covered,
			area: { x: area.x, y: area.y, width: area.width, height: area.height },
		};
	}
	return {
		agentMini: live && inChat ? mini("agent") : null,
		personMini: selectedTab === null ? null : mini("person"),
		agentSlot: live ? rectangle("[data-tedix-desktop-browser-slot]") : null,
		personSlot:
			selectedTab === null ||
			document.querySelector(
				'[role="menu"] [data-tedix-person-browser-action="default"]',
			)
				? null
				: rectangle(`[data-tedix-person-browser-slot="${selectedTab}"]`),
		actions: world.browserDockActions.splice(0),
	};
}

/** The account in the signed-in OS shell, independent of the chat on screen. */
export function readBrowserAccount() {
	const markers = document.querySelectorAll(
		"[data-tedix-browser-person][data-tedix-browser-organization]",
	);
	if (markers.length !== 1) return null;
	const person = markers[0]!.getAttribute("data-tedix-browser-person");
	const organization = markers[0]!.getAttribute(
		"data-tedix-browser-organization",
	);
	return person && organization ? JSON.stringify([organization, person]) : null;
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
	if (chats.length !== 1) return null;
	const chat = chats[0]!;
	const named = chat
		.getAttribute("data-tedix-person-browser-chat")!
		.slice(0, 2000);
	const workspaceId = chat.getAttribute(
		"data-tedix-person-browser-chat-workspace",
	);
	if (!workspaceId || named === "none") return named;
	try {
		return JSON.stringify({ ...JSON.parse(named), workspaceId });
	} catch {
		return named;
	}
}
