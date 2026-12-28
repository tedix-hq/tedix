import { randomUUID } from "node:crypto";
import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { app, type BrowserWindow, dialog } from "electron";
import {
	BROWSER_REQUEST_UNKNOWN,
	BrowserCallSchema,
	type BrowserChat,
	BrowserChatSchema,
	browserSocketNames,
	BrowserRouteSchema,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { AskAnswer, AskFile } from "@tedix/api-contract/utils/browser-ask";
import {
	offerToChat,
	readBrowserChat,
	readBrowserDock,
	readBrowserWorkspace,
} from "./browser-dock-document";
import { preparePersonSession } from "./browser-identity";
import { recentAddresses } from "./browser-recents";
import { browserPerson } from "./desktop-browser-permissions";
import {
	type BrowserProfile,
	defaultProfile,
	type OpenedTab,
	openPersonBrowser,
} from "./person-browser-window";
import { openBrowserWindow, TEDIX_PAGE_REFUSED } from "./browser-window";
import { isOsPage, isTedixSignInHost } from "./navigation";
import { sharedBrowserConnection } from "./shared-browser-connection";
import { desktopChannel } from "./channel";
import { computer } from "./computer";
import type { WorkspaceFiles } from "./workspace-files";

const NOBODY_ANSWERED = `Nobody answered on the ${computer} within two minutes, so no browser tab was opened. You can ask again.`;

export function startDesktopBrowser(
	state: {
		mainWindow?: BrowserWindow;
		os?: Electron.WebContentsView;
		settingsView?: Electron.WebContentsView;
	},
	log: (message: string) => void,
	{ enableAgentSocket = true, allowsPage = isOsPage } = {},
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
			/** Its chat was on screen here, so it shows only with that chat. */
			seen: boolean;
			browser: Exclude<Awaited<ReturnType<typeof openBrowserWindow>>, string>;
		}
	>();
	// The agent socket reaches a person's tab only through the tab's own share.
	const personTabs = new Map<number, ReturnType<typeof openPersonBrowser>>();
	let server: Server | undefined;
	let nextKey = 0;
	let uses = 0;
	let opening = false;
	/** The chat on screen, as the last look at the OS page found it. */
	let openChat: string | null = null;
	/** The tab a tedi opened that belongs on screen now. */
	function frontTab() {
		const all = [...tabs.values()];
		const own = all.filter((tab) => tab.chat === openChat);
		return (own.length ? own : all.filter((tab) => !tab.seen))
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
			opened,
		);
		personTabs.set(key, tab);
		if (!opened?.background || selected === null) updateSelection(key);
		return tab;
	}
	function personAction(parent: BrowserWindow, action: string) {
		if (action === "default" || action === "private") {
			const profile: BrowserProfile =
				action === "default"
					? defaultProfile
					: { name: "Private", partition: randomUUID() };
			// A Tedi can also open a private profile. Only configure profiles started here.
			preparePersonSession(profile.partition);
			return void openPersonTab(parent, profile);
		}
		const [command, keyText] = action.split(":");
		const key = Number(keyText);
		const tab = personTabs.get(key);
		if (!tab || tab.floating) return;
		if (command === "select") updateSelection(key);
		if (command === "close") tab.close();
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
	function offerChat(marker: string | null) {
		const chat = parseChat(marker);
		for (const tab of personTabs.values()) {
			if (marker === "none") tab.leaveChat();
			tab.setChat(chat, server?.listening ? "ready" : "unavailable");
		}
		openChat = chat?.chat ?? null;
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
		for (const { browser } of tabs.values()) browser.setWorkspace(files);
	}
	/** The chat on screen right now; the offer in a tab can be a moment old. */
	async function readOpenChat() {
		const contents = state.os?.webContents;
		if (!contents || contents.isDestroyed() || !allowsPage(contents.getURL()))
			return null;
		const marker = (await Promise.race([
			contents.executeJavaScriptInIsolatedWorld(102, [
				{ code: `(${readBrowserChat.toString()})()` },
			]),
			// A page too busy to answer names no chat.
			new Promise((resolve) => setTimeout(resolve, 2000, null)),
		]).catch(() => null)) as string | null;
		return parseChat(marker);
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
		for (const tab of personTabs.values()) tab.leaveChat();
	}
	let stopped = false;
	// Checks in a row without room, so an opening panel does not flash a notice.
	let crampedChecks = 0;

	let miniBefore = "";
	let timer: ReturnType<typeof setTimeout>;
	async function layout() {
		const parent = state.mainWindow;
		const view = state.os;
		const contents = view?.webContents;
		let agentSlot: Electron.Rectangle | null = null;
		let personSlot: Electron.Rectangle | null = null;
		let agentMini = false;
		let personMini = false;
		let chatArea = false;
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
				inChat: front !== undefined && front.chat === openChat,
				recording: front?.browser.recording ?? false,
				selected,
				tabs: snapshot,
				cramped: crampedChecks > 2,
				// The page names its chat only while a tab needs it.
				floating: snapshot.length < personTabs.size || tabs.size > 0 || opening,
			};
			const data = (await contents
				.executeJavaScriptInIsolatedWorld(102, [
					{
						code: `({chat: (${readBrowserChat.toString()})(), workspace: (${readBrowserWorkspace.toString()})(), ...(${readBrowserDock.toString()})(${JSON.stringify(dock)})})`,
					},
				])
				.catch(() => null)) as
				| (ReturnType<typeof readBrowserDock> & {
						chat: ReturnType<typeof readBrowserChat>;
						workspace: ReturnType<typeof readBrowserWorkspace>;
				  })
				| null;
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
				for (const action of data.actions) personAction(parent, action);
				offerChat(data.chat);
				offerWorkspace(data.workspace, data.chat);
				chatArea = data.chatArea;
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
		const latest = frontTab();
		for (const tab of tabs.values()) {
			// An older Tedix OS has no such area; its tabs keep their own window.
			tab.seen ||= chatArea && tab.chat === openChat;
			tab.browser.place(tab === latest ? agentSlot : null, agentMini, tab.seen);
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
		} = call;
		if (request.action !== "open") {
			// An empty list in a browser-only chat can ask about the foreground
			// tab once. No tab details leave Desktop before the person agrees.
			if (
				request.action === "list" &&
				selected !== null &&
				openChat === chat &&
				![...personTabs.values()].some((tab) => tab.share?.chat === chat)
			) {
				await personTabs
					.get(selected)
					?.requestShare(chat, organization, tedi, signal);
			}
			const reachable = [
				...[...tabs].map(([id, { browser, organization, chat, tedi }]) => ({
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
			if (!tab) throw Error();
			const opened = tabs.get(tab.id);
			if (opened) opened.used = ++uses;
			return tab.run(request, call.largePicture);
		}
		const { origin, hostname } = new URL(request.url);
		if (isTedixSignInHost(hostname)) return TEDIX_PAGE_REFUSED;
		const parent = state.mainWindow;
		if (!parent?.isVisible() || opening || tabs.size >= 4)
			return "Open Tedix Desktop and close any unused browser tabs first.";
		opening = true;
		try {
			// A person needs time to read the dialog and answer it.
			const unanswered = setTimeout(() => abort.abort(NOBODY_ANSWERED), 120000);
			const answer = await dialog
				.showMessageBox(parent, {
					type: "question",
					message: `Allow a Tedi to use a browser tab on ${origin}?`,
					// Any program of this user can send a request under any name.
					detail: `The request says it comes from the Tedi “${tedi}” in “${organization}”. Tedix cannot verify that name, so allow this only if you expect it.\n\nIt can see pages on ${origin} and use them for up to 30 minutes: read page text, console messages and request summaries, click, type, scroll, drag, choose options and record a video, which is saved in your Downloads folder. Files it downloads from this site go to the Files of its chat's workspace. It gets only files you pick yourself. Take control before signing in. Handing back shares visible page content with the Tedi.\n\nA private tab starts signed out and forgets everything when it closes. A tab with saved sign-ins keeps you signed in on this ${computer}, so the Tedi acts on ${origin} as you.`,
					buttons: ["Cancel", "Allow private tab", "Allow with saved sign-ins"],
					cancelId: 0,
					defaultId: 0,
					signal,
				})
				.finally(() => clearTimeout(unanswered));
			if (signal.reason === NOBODY_ANSWERED) return NOBODY_ANSWERED;
			if (answer.response === 0 || signal.aborted || parent.isDestroyed())
				return "Permission declined";
			const tab = randomUUID();
			const profile: BrowserProfile =
				answer.response === 2
					? { name: "Tedi", partition: "persist:tedix-agent-browser" }
					: { name: "Private", partition: randomUUID() };
			const browser = await openBrowserWindow(
				parent,
				request.url,
				() => tabs.delete(tab),
				profile.partition,
				() => filesOf(chat),
				(from, background) =>
					openPersonTab(parent, profile, { from, background, floating: false })
						.page,
			);
			if (typeof browser === "string") return browser;
			if (signal.aborted) {
				browser.close();
				throw Error();
			}
			tabs.set(tab, {
				organization,
				chat,
				tedi,
				used: ++uses,
				seen: false,
				browser,
			});
			return JSON.stringify({ tab, origin });
		} finally {
			opening = false;
		}
	}
	const listener = createServer((socket) => {
		const abort = new AbortController();
		socket.once("close", () => abort.abort());
		socket.on("error", () => socket.destroy());
		// Longer than the dialog, so the caller hears that nobody answered.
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
					return { result: await handle(call.data, abort) };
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
