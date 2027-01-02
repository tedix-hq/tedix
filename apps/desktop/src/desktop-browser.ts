import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow, Notification } from "electron";
import {
	BROWSER_REQUEST_UNKNOWN,
	BrowserCallSchema,
	type BrowserChat,
	BrowserChatSchema,
	browserSocketNames,
	BrowserRouteSchema,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { AskAnswer, AskFile } from "@tedix/api-contract/utils/browser-ask";
import { matchesAgentBrowserChat } from "./browser-chat-binding";
import {
	offerToChat,
	readBrowserChat,
	readBrowserDock,
	readBrowserWorkspace,
} from "./browser-dock-document";
import {
	preparePersonSession,
	protectBrowserProfile,
} from "./browser-identity";
import { browserNetworkRefusal } from "./browser-public-network";
import { recentAddresses } from "./browser-recents";
import { browserPerson } from "./desktop-browser-permissions";
import {
	type BrowserProfile,
	defaultProfile,
	type OpenedTab,
	openPersonBrowser,
} from "./person-browser-window";
import { openBrowserWindow } from "./browser-window";
import { browserChatDestination, isOsPage } from "./navigation";
import { sharedBrowserConnection } from "./shared-browser-connection";
import { desktopChannel, desktopName, isolatedDesktop } from "./channel";
import { canNotify } from "./mac-notifications";
import { browserNotice, setBrowserNotice } from "./browser-notice";
import type { WorkspaceFiles } from "./workspace-files";

const OPEN_CHAT = `No tab opened in ${desktopName}. Open the chat that requested the tab in Chat, then retry there. If that chat is missing, start a chat with the same agent in ${desktopName} and ask it to open the site.`;
const TAB_LIMIT = 4;

export function startDesktopBrowser(
	state: {
		mainWindow?: BrowserWindow;
		os?: Electron.WebContentsView;
		settingsView?: Electron.WebContentsView;
	},
	log: (message: string) => void,
	{
		enableAgentSocket = true,
		allowsPage = isOsPage,
		openOsPage,
		onNotice,
	}: {
		enableAgentSocket?: boolean;
		allowsPage?: typeof isOsPage;
		openOsPage?: (path: string) => Promise<void>;
		/** The window's notice about a refused tab changed. */
		onNotice?: () => void;
	} = {},
) {
	const path = join(homedir(), browserSocketNames[desktopChannel]);
	const tabs = new Map<
		string,
		{
			organization: string;
			chat: string;
			tedi: string;
			/** Counts up, so the tab a tedi used last is the one on show. */
			used: number;
			number: number;
			browser: Awaited<ReturnType<typeof openBrowserWindow>>;
		}
	>();
	// The agent socket reaches a person's tab only through the tab's own share.
	const personTabs = new Map<number, ReturnType<typeof openPersonBrowser>>();
	let server: Server | undefined;
	let nextKey = 0;
	let uses = 0;
	let pendingTabs = 0;
	function showNotice(next: Parameters<typeof setBrowserNotice>[0]) {
		setBrowserNotice(next);
		onNotice?.();
	}
	/** The chat on screen, as the last look at the OS page found it. */
	let openChat: string | null = null;
	/** The tab a tedi opened that belongs on screen now. */
	function frontTab() {
		return [...tabs.values()]
			.filter((tab) => tab.chat === openChat)
			.toSorted((a, b) => a.used - b.used)
			.at(-1);
	}
	let selected: number | null = null;
	function updateSelection(preferred?: number) {
		const docked = [...personTabs].filter(([, tab]) => !tab.floating);
		selected = preferred ?? docked.at(-1)?.[0] ?? null;
	}
	function openPersonTab(
		parent: BrowserWindow,
		profile: BrowserProfile,
		opened?: OpenedTab & {
			/** The tab that opened it; it comes back when this one closes. */
			by?: number;
			/** Stays behind the tab on show, which a tedi is using. */
			background: boolean;
		},
	) {
		const key = ++nextKey;
		const tab = openPersonBrowser(
			parent,
			profile,
			() => {
				personTabs.delete(key);
				if (selected !== key) return;
				const { by } = opened ?? {};
				const opener = by === undefined ? undefined : personTabs.get(by);
				updateSelection(opener && !opener.floating ? by : undefined);
			},
			() => {
				if (!tab.floating) updateSelection(key);
				else if (selected === key) updateSelection();
			},
			() => updateSelection(key),
			readOpenChat,
			() => browserPerson(state),
			addToChat,
			filesOf,
			profile.name === "Default" ? recentAddresses : null,
			(from, background) =>
				openPersonTab(parent, profile, {
					from,
					background,
					floating: tab.floating && !background,
					by: key,
				}).page,
			(action) => {
				if (action === "new") {
					const next = openPersonTab(
						parent,
						profile,
						tab.floating
							? {
									from: { url: "" },
									background: false,
									floating: true,
								}
							: undefined,
					);
					next.focus(true);
					return;
				}
				const keys = [...personTabs.keys()];
				let target: number | undefined;
				if (typeof action === "number") {
					target = keys.at(action === 9 ? -1 : action - 1);
				} else {
					const offset = action === "next" ? 1 : -1;
					target =
						keys[(keys.indexOf(key) + offset + keys.length) % keys.length];
				}
				if (target === undefined) return;
				const next = personTabs.get(target);
				if (!next || next === tab) return;
				if (!next.floating) updateSelection(target);
				next.focus();
			},
			opened,
		);
		personTabs.set(key, tab);
		if (!opened?.floating && (!opened?.background || selected === null))
			updateSelection(key);
		return tab;
	}
	function prepareDefaultProfile() {
		preparePersonSession(defaultProfile.partition);
		if (isolatedDesktop) return protectBrowserProfile(defaultProfile.partition);
	}
	async function personAction(parent: BrowserWindow, action: string) {
		const pullRequest =
			/^pull-request:([a-z\d-]+\/[\w.-]+\/pull\/[1-9]\d*)$/i.exec(action);
		if (pullRequest) {
			await prepareDefaultProfile();
			if (parent.isDestroyed()) return;
			openPersonTab(parent, defaultProfile, {
				from: { url: `https://github.com/${pullRequest[1]}` },
				background: false,
				floating: false,
			});
			return;
		}
		if (action === "default" || action === "private") {
			const profile: BrowserProfile =
				action === "default"
					? defaultProfile
					: { name: "Private", partition: randomUUID() };
			if (profile === defaultProfile) await prepareDefaultProfile();
			else preparePersonSession(profile.partition);
			if (parent.isDestroyed()) return;
			return void openPersonTab(parent, profile);
		}
		const [command, keyText] = action.split(":");
		const key = Number(keyText);
		const tab = personTabs.get(key);
		if (!tab || tab.floating) return;
		if (command === "select") updateSelection(key);
		if (command === "close") tab.requestClose();
		if (command === "float") tab.float();
	}
	/** Tabs can be shared only where a tedi's calls arrive. */
	function parseChat(marker: string | null): BrowserChat | null {
		if (!marker || !server?.listening) return null;
		try {
			const chat = BrowserChatSchema.parse(JSON.parse(marker));
			// The name goes into a question, so it must not reshape it.
			chat.tedi.name = chat.tedi.name
				.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}\s]+/gu, " ")
				.trim()
				.slice(0, 80);
			return chat.tedi.name ? chat : null;
		} catch {
			// No tedi here, or an older or newer page: nothing to share with.
			return null;
		}
	}
	// Keep only destinations observed in this signed-in view. Socket callers
	// cannot supply a destination for a notification click.
	const destinations = new Map<string, URL>();
	function offerChat(marker: string | null, url?: string) {
		const chat = parseChat(marker);
		for (const tab of personTabs.values()) {
			if (marker === "none") tab.leaveChat();
			tab.setChat(chat, server?.listening ? "ready" : "unavailable");
		}
		openChat = chat?.chat ?? null;
		if (openChat && url && !destinations.has(openChat)) {
			const destination = browserChatDestination(url);
			if (destination) destinations.set(openChat, destination);
		}
		for (const tab of tabs.values())
			if (
				!matchesAgentBrowserChat(
					chat,
					tab.organization,
					tab.chat,
					tab.tedi,
					tab.browser.signedIn,
				)
			)
				tab.browser.close();
	}
	/** The workspace of each chat that was open here, by the chat's key. */
	const workspaces = new Map<string, string>();
	function filesIn(workspaceId: string | null | undefined) {
		const contents = state.os?.webContents;
		if (!workspaceId || !contents || contents.isDestroyed()) return null;
		const url = contents.getURL();
		if (!allowsPage(url)) return null;
		const { origin } = new URL(url);
		return { session: contents.session, origin, workspaceId };
	}
	const filesOf = (chat: string): WorkspaceFiles | null =>
		filesIn(workspaces.get(chat));
	function offerWorkspace(id: string | null, marker: string | null) {
		const chat = parseChat(marker)?.chat;
		if (id && chat) workspaces.set(chat, id);
		const files = filesIn(id);
		for (const tab of personTabs.values()) tab.setWorkspace(files);
	}
	/** The chat on screen right now; the offer in a tab can be a moment old. */
	async function readOpenChat() {
		const contents = state.os?.webContents;
		if (!contents || contents.isDestroyed() || !allowsPage(contents.getURL()))
			return null;
		const url = contents.getURL();
		const marker = (await Promise.race([
			contents.executeJavaScriptInIsolatedWorld(102, [
				{ code: `(${readBrowserChat.toString()})()` },
			]),
			// A page too busy to answer names no chat.
			new Promise((resolve) => setTimeout(resolve, 2000, null)),
		]).catch(() => null)) as string | null;
		return state.os?.webContents === contents &&
			!contents.isDestroyed() &&
			contents.getURL() === url
			? parseChat(marker)
			: null;
	}
	/** The person takes something from their tab into the message beside it. */
	async function addToChat(files: AskFile[]): Promise<AskAnswer> {
		const contents = state.os?.webContents;
		if (!contents || contents.isDestroyed() || !allowsPage(contents.getURL()))
			return "none";
		const answer: AskAnswer = await contents.executeJavaScriptInIsolatedWorld(
			102,
			[
				{
					code: `(${offerToChat.toString()})(${JSON.stringify(JSON.stringify(files))})`,
				},
			],
		);
		if (answer === "added") {
			// The question comes next, so typing goes to the message.
			state.mainWindow?.focus();
			contents.focus();
		}
		return answer;
	}
	// Signing out or opening another organization leaves the chats behind.
	let osOrigin: string | undefined;
	function followOsPage(contents: Electron.WebContents | undefined) {
		if (!contents || contents.isDestroyed()) return;
		const origin = URL.parse(contents.getURL())?.origin;
		if (origin === osOrigin) return;
		osOrigin = origin;
		workspaces.clear();
		destinations.clear();
		if (browserNotice()) showNotice(undefined);
		for (const tab of personTabs.values()) tab.leaveChat();
		for (const tab of tabs.values()) tab.browser.close();
	}
	let stopped = false;
	// Checks in a row without room, so an opening panel does not flash a notice.
	let crampedChecks = 0;

	let miniBefore = "";
	/** Where the tabs were placed when the OS page last answered. */
	let placed: {
		agentSlot: Electron.Rectangle | null;
		agentMini: boolean;
		personSlot: Electron.Rectangle | null;
		personMini: boolean;
	} = {
		agentSlot: null,
		agentMini: false,
		personSlot: null,
		personMini: false,
	};
	let timer: ReturnType<typeof setTimeout>;
	async function layout() {
		const parent = state.mainWindow;
		const view = state.os;
		const contents = view?.webContents;
		let agentSlot: Electron.Rectangle | null = null;
		let personSlot: Electron.Rectangle | null = null;
		let agentMini = false;
		let personMini = false;
		let cramped = false;
		followOsPage(contents);
		if (!contents || contents.isDestroyed() || !allowsPage(contents.getURL())) {
			offerChat(null);
			offerWorkspace(null, null);
		}
		if (
			parent &&
			!parent.isDestroyed() &&
			parent.isVisible() &&
			view &&
			contents &&
			!contents.isDestroyed() &&
			allowsPage(contents.getURL())
		) {
			const zoom = contents.getZoomFactor();
			const url = contents.getURL();
			const snapshot = [...personTabs].flatMap(([key, tab]) =>
				tab.floating ? [] : [{ key, ...tab.metadata() }],
			);
			const keyBefore = selected;
			const front = frontTab();
			const dock: Parameters<typeof readBrowserDock>[0] = {
				live: front !== undefined,
				tabNumber: front?.number,
				inChat: front !== undefined && front.chat === openChat,
				recording: front?.browser.recording ?? false,
				selected,
				tabs: snapshot,
				cramped: crampedChecks > 2,
				// The page names its chat only while a tab needs it.
				floating: snapshot.length < personTabs.size,
			};
			// A page that is reloading may never answer, and then no later check
			// would run. Give up on the read, as the chat read does.
			const data = (await Promise.race([
				contents
					.executeJavaScriptInIsolatedWorld(102, [
						{
							code: `({chat: (${readBrowserChat.toString()})(), workspace: (${readBrowserWorkspace.toString()})(), ...(${readBrowserDock.toString()})(${JSON.stringify(dock)})})`,
						},
					])
					.catch(() => null),
				new Promise((resolve) => setTimeout(resolve, 2000, null)),
			])) as
				| (ReturnType<typeof readBrowserDock> & {
						chat: ReturnType<typeof readBrowserChat>;
						workspace: ReturnType<typeof readBrowserWorkspace>;
				  })
				| null;
			// Unreadable for now, such as during a reload: the tabs stay where they were.
			if (!data) {
				agentSlot = placed.agentSlot;
				agentMini = placed.agentMini;
				personSlot = placed.personSlot;
				personMini = placed.personMini;
			}
			if (
				data &&
				!parent.isDestroyed() &&
				parent.isVisible() &&
				!contents.isDestroyed() &&
				contents.getURL() === url &&
				view === state.os &&
				!state.settingsView?.getVisible() &&
				zoom === contents.getZoomFactor()
			) {
				for (const action of data.actions)
					void personAction(parent, action).catch(() =>
						log("Could not open browser tab"),
					);
				offerChat(data.chat, url);
				offerWorkspace(data.workspace, data.chat);
				// A docked tab is a view of this window, placed inside its content.
				const area = view.getBounds();
				const position = (rect: Electron.Rectangle & { covered: boolean }) => {
					const x = Math.round(rect.x * zoom);
					const y = Math.round(rect.y * zoom);
					const width = Math.round(rect.width * zoom);
					const height = Math.round(rect.height * zoom);
					if (
						x < 0 ||
						y < 0 ||
						width < 240 ||
						height < 120 ||
						x + width > area.width + 1 ||
						y + height > area.height + 1
					)
						return null;
					return {
						x: area.x + x,
						y: area.y + y,
						width,
						height,
					};
				};
				/** Stays inside the chat's own area, whatever the page asks for. */
				const inArea = (player: NonNullable<typeof data.agentMini>) => {
					const edges = (from: number, size: number, room: number) =>
						[
							Math.max(0, Math.ceil(from * zoom)),
							Math.min(room, Math.floor((from + size) * zoom)),
						] as const;
					const [left, right] = edges(
						player.area.x,
						player.area.width,
						area.width,
					);
					const [top, bottom] = edges(
						player.area.y,
						player.area.height,
						area.height,
					);
					const x = Math.max(left, Math.round(player.x * zoom));
					const y = Math.max(top, Math.round(player.y * zoom));
					const width =
						Math.min(right, Math.round((player.x + player.width) * zoom)) - x;
					const height =
						Math.min(bottom, Math.round((player.y + player.height) * zoom)) - y;
					return player.covered || width < 120 || height < 68
						? null
						: {
								x: area.x + x,
								y: area.y + y,
								width,
								height,
							};
				};
				if (data.agentSlot && !data.agentSlot.covered)
					agentSlot = position(data.agentSlot);
				if (!data.agentSlot && data.agentMini) {
					agentSlot = inArea(data.agentMini);
					agentMini = true;
				}
				if (selected === keyBefore && data.personSlot) {
					const docked = position(data.personSlot);
					cramped = !docked;
					if (!data.personSlot.covered) personSlot = docked;
				} else if (selected === keyBefore && data.personMini) {
					personSlot = inArea(data.personMini);
					personMini = true;
				}
			}
		}
		crampedChecks = cramped ? crampedChecks + 1 : 0;
		placed = { agentSlot, agentMini, personSlot, personMini };
		const latest = frontTab();
		for (const tab of tabs.values()) {
			tab.browser.place(tab === latest ? agentSlot : null, agentMini);
		}
		for (const [key, tab] of personTabs)
			tab.place(key === selected ? personSlot : null, personMini);
		const miniNow = JSON.stringify([
			agentMini && agentSlot,
			personMini && personSlot,
		]);
		// The page follows a mini player closely while the person drags it.
		const moving = miniNow !== miniBefore;
		miniBefore = miniNow;
		if (!stopped)
			timer = setTimeout(
				tick,
				parent?.isDestroyed() !== false || !parent.isVisible()
					? 500
					: moving
						? 16
						: 120,
			);
	}
	const connection = sharedBrowserConnection(log, (key) => {
		for (const tab of personTabs.values())
			if (tab.share?.chat === key) tab.connectionFailed();
	});
	function tick() {
		if (enableAgentSocket && !stopped)
			connection.sync(
				[...personTabs.values()].flatMap((tab) =>
					tab.share ? [tab.share] : [],
				),
			);
		void layout().catch(() => {
			if (!stopped) timer = setTimeout(tick, 500);
		});
	}
	timer = setTimeout(tick, 0);
	function stopDock() {
		stopped = true;
		connection.sync([]);
		clearTimeout(timer);
		app.off("will-quit", stopDock);
		for (const tab of personTabs.values()) tab.close();
		for (const tab of tabs.values()) tab.browser.close();
	}
	app.once("will-quit", stopDock);
	if (!enableAgentSocket) return stopDock;

	async function handle(
		call: ReturnType<typeof BrowserCallSchema.parse>,
		abort: AbortController,
	) {
		const { signal } = abort;
		const {
			organization,
			chat,
			requestedBy: { id: tedi },
			request,
			browserMessageAt,
		} = call;
		const sameChat = (open: BrowserChat | null) =>
			matchesAgentBrowserChat(open, organization, chat, tedi, isolatedDesktop);
		const chatIsOpen = async () => sameChat(await readOpenChat());
		if (request.action !== "open") {
			// An empty list can find a remembered foreground tab, or ask once in
			// a browser-only chat. No tab details leave Desktop without permission.
			if (
				request.action === "list" &&
				selected !== null &&
				openChat === chat &&
				![...tabs.values()].some((tab) => tab.chat === chat) &&
				![...personTabs.values()].some((tab) => tab.share?.chat === chat)
			) {
				await personTabs
					.get(selected)
					?.requestShare(chat, organization, tedi, signal, browserMessageAt);
			}
			const mayUseAgentTab =
				(request.action === "list"
					? [...tabs.values()].some((tab) => tab.chat === chat)
					: tabs.has(request.tab)) && (await chatIsOpen());
			const reachable = [
				...(mayUseAgentTab ? [...tabs] : [])
					.filter(([, { browser }]) => !browser.signedIn || browserMessageAt)
					.map(([id, { browser, organization, chat, tedi }]) => ({
						organization,
						chat,
						tedi,
						id,
						origin: browser.origin,
						paused: browser.paused,
						run: browser.run,
						sharedByPerson: false,
					})),
				...[...personTabs.values()].flatMap(({ share }) =>
					share ? [{ ...share, sharedByPerson: true }] : [],
				),
			].filter(
				(tab) =>
					tab.chat === chat &&
					tab.organization === organization &&
					tab.tedi === tedi,
			);
			if (request.action === "list")
				return JSON.stringify({
					tabs: reachable.map(({ id, origin, sharedByPerson, paused }) => ({
						tab: id,
						origin,
						sharedByPerson,
						paused,
					})),
				});
			const tab = reachable.find(({ id }) => id === request.tab);
			if (!tab)
				return "This tab is unavailable. Use list in the open chat to find a tab, or ask the Tedi to open the site again.";
			const opened = tabs.get(tab.id);
			if (opened) opened.used = ++uses;
			return tab.run(request, call.largePicture, browserMessageAt);
		}
		const refusal = browserNetworkRefusal(request.url);
		if (refusal) return { error: refusal };
		const parent = state.mainWindow;
		const binding = await readOpenChat();
		const signedIn = Boolean(
			isolatedDesktop && binding?.workspaceId && browserMessageAt,
		);
		if (signal.aborted) return { error: "Browser request cancelled." };
		if (
			!parent ||
			parent.isDestroyed() ||
			!parent.isVisible() ||
			parent.isMinimized() ||
			state.settingsView?.getVisible() ||
			!binding ||
			!sameChat(binding) ||
			(binding.sharedOnly && !signedIn)
		) {
			// The socket carries an opaque key. Never navigate to an unverified
			// chat or reveal its site, identity or contents on the lock screen.
			const destination = destinations.get(chat);
			const returnToChat = () => {
				if (!parent || parent.isDestroyed()) return;
				const contents = state.os?.webContents;
				if (
					destination &&
					destinations.get(chat) === destination &&
					openOsPage &&
					contents &&
					!contents.isDestroyed() &&
					URL.parse(contents.getURL())?.origin === destination.origin &&
					(openChat !== chat || state.settingsView?.getVisible())
				) {
					void openOsPage(destination.pathname + destination.search);
					return;
				}
				if (parent.isMinimized()) parent.restore();
				parent.show();
			};
			// The window says it whatever the notification choice is.
			showNotice({
				chat,
				...(destination && openOsPage ? { openChat: returnToChat } : {}),
			});
			if (parent && !parent.isDestroyed() && canNotify()) {
				const notice = new Notification({
					title: `${desktopName} couldn’t open a browser tab`,
					body: destination
						? "Click to return to the requesting chat. Retry there to open the tab."
						: "Click to show Desktop. Ask the agent to open the site from a visible chat.",
				});
				notice.once("click", returnToChat);
				notice.show();
			}
			return { error: OPEN_CHAT };
		}
		if (tabs.size + pendingTabs >= TAB_LIMIT)
			return {
				error:
					"Tedix keeps up to four Tedi tabs open so you can keep track of them. Stop an unused tab, then ask the Tedi to try again.",
			};
		pendingTabs++;
		const tab = randomUUID();
		let browser: Awaited<ReturnType<typeof openBrowserWindow>>;
		try {
			if (signedIn) await prepareDefaultProfile();
			if (signal.aborted || parent.isDestroyed())
				return { error: "Browser request cancelled." };
			browser = await openBrowserWindow(
				parent,
				request.url,
				() => tabs.delete(tab),
				binding.tedi.name,
				chatIsOpen,
				() => (binding.sharedOnly ? null : filesIn(binding.workspaceId)),
				signedIn,
			);
			if (!(await chatIsOpen()) || signal.aborted || parent.isDestroyed()) {
				browser.close();
				return {
					error:
						"The tab closed while opening. Check the requesting chat before retrying.",
				};
			}
			tabs.set(tab, {
				organization,
				chat,
				tedi,
				used: ++uses,
				number: uses,
				browser,
			});
			if (browserNotice()?.chat === chat) showNotice(undefined);
		} catch {
			return {
				error:
					"Tedix could not protect this tab’s network connection. Ask the Tedi to try opening the site again.",
			};
		} finally {
			pendingTabs--;
		}
		signal.addEventListener("abort", browser.close, { once: true });
		try {
			const notice = await browser.load();
			if (!tabs.has(tab))
				return {
					error:
						"The tab closed while opening. Check the requesting chat before retrying.",
				};
			return JSON.stringify({
				tab,
				origin: browser.origin,
				...(notice ? { notice } : {}),
			});
		} finally {
			signal.removeEventListener("abort", browser.close);
		}
	}
	const listener = createServer((socket) => {
		const abort = new AbortController();
		socket.once("close", () => abort.abort());
		socket.on("error", () => socket.destroy());
		// Long enough for the tab to answer an action that needs the person.
		socket.setTimeout(123000, () => socket.destroy());
		let buffer = "";
		socket.setEncoding("utf8").on("data", (chunk) => {
			buffer += chunk;
			if (buffer.length > 20000) {
				socket.destroy();
				return;
			}
			if (!buffer.includes("\n")) return;
			socket.pause();
			void Promise.resolve()
				.then(async () => {
					const input = JSON.parse(buffer);
					if (input?.route !== undefined) {
						const { route, tab } = BrowserRouteSchema.parse(input);
						const owns =
							[...tabs].some(
								([id, t]) => t.chat === route && (!tab || id === tab),
							) ||
							[...personTabs.values()].some(
								(t) => t.share?.chat === route && (!tab || t.share.id === tab),
							);
						const focused = openChat === route && state.mainWindow?.isFocused();
						return {
							result: owns
								? focused
									? "active-owner"
									: "owner"
								: focused
									? "focused"
									: openChat === route
										? "chat"
										: "none",
						};
					}
					const call = BrowserCallSchema.safeParse(input);
					if (!call.success) return { error: BROWSER_REQUEST_UNKNOWN };
					const result = await handle(call.data, abort);
					return typeof result === "string" ? { result } : result;
				})
				.catch(() => ({ error: "Browser tab unavailable" }))
				.then((answer) => socket.end(JSON.stringify(answer)));
		});
	});
	const unavailable = () => log("Desktop browser unavailable");
	server = listener;
	listener.on("error", unavailable);
	try {
		// Each channel holds its own single-instance lock before starting this listener.
		const stale = lstatSync(path, { throwIfNoEntry: false });
		if (stale) {
			if (!stale.isSocket() || stale.uid !== process.getuid?.())
				return unavailable();
			unlinkSync(path);
		}
		listener.listen(path, () => {
			try {
				chmodSync(path, 0o600);
			} catch {
				listener.close();
				unavailable();
			}
		});
		app.once("will-quit", () => {
			listener.close();
			for (const tab of tabs.values()) tab.browser.close();
		});
	} catch {
		unavailable();
	}
}
