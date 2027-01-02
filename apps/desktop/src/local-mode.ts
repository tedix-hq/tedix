import {
	app,
	type BaseWindow,
	BrowserWindow,
	dialog,
	session,
	WebContentsView,
} from "electron";
import { startDesktopBrowser } from "./desktop-browser";
import { desktopUserAgent } from "./channel";
import {
	allowChatWindow,
	allowSpeakerWindow,
	CHAT_WINDOW_MARKS,
	lockSpeakerWindow,
} from "./desktop-window-navigation";
import { windowState } from "./desktop-window-state";
import {
	defaultLocalOrigin,
	localOrigin,
	localPageAllowed,
	localRequestAllowed,
} from "./local-origin";
import {
	bundledLocalAvailable,
	bundledLocalRunning,
	cloudflareAccounts,
	type CloudflareAccount,
	cloudflareSignedOut,
	demoInference,
	prepareRuntime,
	startBundledLocal,
	type DemoCloudflare,
	signInToCloudflare,
	LocalStartError,
} from "./local-service";
import {
	actionOrigin,
	cloudflarePage,
	errorPage,
	folderOptionsPage,
	keysPage,
	type LocalUpdate,
	progressPage,
	setupPageUrl,
	toolbarHeight,
	workspaceToolbar,
} from "./local-setup-page";
import {
	type ApiKeyProvider,
	apiKeyLabel,
	keychainAvailable,
	keychainKey,
	keychainProviders,
	keyHint,
	removeKeychainKey,
	saveKeychainKey,
} from "./local-api-keys";
import { ollamaMemoryNotice } from "./local-model-memory";
import { chatOnlyModels, discoverLocalModels } from "./local-model-scan";
import { SUGGESTED_LOCAL_MODEL } from "@tedix/api-contract/schemas/local-model";
import { validModelPort, localModelProviders } from "./local-model-client";
import { findModelServer, taskSources } from "./local-task-sources";
import { localAddress } from "./local-ports";
import { startLocalWorkspace, stopFolderTasks } from "./local-workspace";
import { log } from "./log";
import { answerNotifications, askingNotifications } from "./mac-notifications";
import {
	chatReturnPage,
	isChatPopOut,
	isSpeakerWindow,
	showsChat,
} from "./navigation";
import { saveSettings, settings } from "./setup-runtime";
import { reloadSaved, saveBeforeClose } from "./save-open-files";

const PARTITION = "persist:tedix-local";
let window: BrowserWindow | undefined;
let workspace: WebContentsView | undefined;
/** Chats of the open workspace in their own windows. They close with it. */
const chatWindows = new Set<BrowserWindow>();
let origin = defaultLocalOrigin;
/** Where the open workspace answers; the bundled one picks free ports. */
const workspaceOrigin = () => (bundled ? localAddress("os") : origin);
let guarded = false;
let bundled = false;
let setupPage = "";
let busy = false;
let startupMessage = "";
let startupDetail: string | undefined;
let accounts: CloudflareAccount[] = [];
let returnToSetup: (() => void) | undefined;
/** The open folder's workspace page, once it is ready. */
let workspacePath: string | undefined;
/** The page that was open before an update, until the workspace shows it again. */
let pageBeforeUpdate: string | undefined;
let memoryCheck: NodeJS.Timeout | undefined;
const MEMORY_CHECK_MS = 30_000;
/** The bar above the open workspace: what it says about chat, and its page. */
let toolbar: { chat: string; page: string } | undefined;
let update: LocalUpdate = { kind: "hidden", text: "", label: "" };
let clickUpdate = () => {};

function showPage(body: string) {
	setupPage = setupPageUrl(body);
	void window?.loadURL(setupPage).catch(() => {});
}

function showProgress(message: string, detail?: string) {
	showPage(progressPage(message, detail));
}

function showError(
	message: string,
	retry: "start" | "reload" | "folder" | "cloudflare" | "chat",
	details?: string,
) {
	hideWorkspace();
	showPage(errorPage(message, retry, details));
}

function hideWorkspace() {
	clearInterval(memoryCheck);
	toolbar = undefined;
	// Another folder can open at the same address, so none may stay behind.
	for (const chat of chatWindows) chat.webContents.close();
	if (!workspace) return;
	window?.contentView.removeChildView(workspace);
	workspace.webContents.close();
	workspace = undefined;
}

/** Whether the person opened Advanced on the Options page now on screen. */
async function advancedOpen(): Promise<boolean> {
	return (
		(await window?.webContents
			.executeJavaScript("document.querySelector('#advanced')?.open === true")
			.catch(() => false)) === true
	);
}

async function showHome(advanced = false) {
	hideWorkspace();
	accounts = [];
	const owner = window;
	const folder = settings().localFolder;
	const render = (
		message: string,
		open: boolean,
		servers?: Parameters<typeof folderOptionsPage>[3],
		selected?: string | null,
	) =>
		showPage(
			folderOptionsPage(
				folder,
				message,
				keychainAvailable,
				servers,
				selected ?? undefined,
				open,
				Boolean(demoInference()),
			),
		);
	render("Looking for agents and models on this Mac…", advanced);
	const page = setupPage;
	const servers = await Promise.all(
		(await discoverLocalModels()).map(async (found) => ({
			...found,
			chatOnly: await chatOnlyModels(found),
		})),
	);
	const server = await findModelServer(
		settings().localModels?.modelKey,
		servers,
	);
	// When the saved model is gone, offer the best of those that are left.
	const shown = server ?? (await findModelServer(undefined, servers));
	const sources = await taskSources(server);
	if (window !== owner || setupPage !== page) return;
	const unavailable = Boolean(!server && settings().localModels?.modelKey);
	// The page loads again with the results, so keep Advanced as the person left it.
	const open = unavailable || (await advancedOpen());
	if (window !== owner || setupPage !== page) return;
	render(
		(unavailable
			? `Your last model is unavailable. ${shown ? "Choose an available model below. " : ""}`
			: "") +
			(sources.length
				? `Found: ${sources.map(({ label }) => label).join(", ")}.`
				: shown
					? ""
					: `No AI found on this Mac yet. Start a model in an app such as Ollama or LM Studio, then choose Check models. In Ollama, ${SUGGESTED_LOCAL_MODEL} is a good first model: it can chat and do tasks, and needs about 7 GB of memory.`),
		open,
		servers,
		// The one chats use, also when nobody has chosen.
		shown && `${shown.provider}:${shown.port}:${shown.ids[0]}`,
	);
}

/**
 * The API keys saved in this Mac's Keychain, and a form to add one. A key
 * entered here goes to its provider for a check and then to the Keychain;
 * Tedix shows only its last four characters.
 */
async function showKeys(message = "") {
	hideWorkspace();
	const owner = window;
	const saved: { provider: ApiKeyProvider; hint: string }[] = [];
	for (const provider of await keychainProviders()) {
		const key = await keychainKey(provider);
		if (key) saved.push({ provider, hint: keyHint(key) });
	}
	if (window !== owner) return;
	showPage(keysPage(saved, message));
}

async function saveKey(provider: ApiKeyProvider, key: string) {
	showProgress(
		"Checking the key with its provider",
		"This takes a few seconds.",
	);
	const page = setupPage;
	const problem = await saveKeychainKey(provider, key);
	if (setupPage !== page) return;
	if (!problem)
		saveSettings({
			keysKeptOnThisMac: settings().keysKeptOnThisMac?.filter(
				(kept) => kept !== provider,
			),
		});
	void showKeys(
		problem ??
			`Saved your ${apiKeyLabel(provider)} in the Keychain. Open your folder again, then choose it in Tasks, under “Who should do this task?”.`,
	);
}

/**
 * The native folder picker, over the given window. Saves the chosen folder.
 * Undefined when the picker didn't open.
 */
export async function pickLocalFolder(
	owner: BaseWindow,
): Promise<"chosen" | "cancelled" | undefined> {
	const current = settings().localFolder;
	// macOS shows the message, not the title, and would start in Downloads.
	const result = await dialog
		.showOpenDialog(owner, {
			title: "Choose a folder for Tedix on this Mac",
			message:
				"Choose a folder to keep your tasks in. An empty folder is fine for a first try. Its workspace and tasks stay on this Mac.",
			buttonLabel: "Use folder",
			properties: ["openDirectory", "createDirectory"],
			defaultPath: current ?? app.getPath("home"),
		})
		.catch(() => undefined);
	if (owner.isDestroyed()) return "cancelled";
	if (!result) return undefined;
	const folder = result.filePaths[0];
	if (result.canceled || !folder) return "cancelled";
	if (folder !== current) {
		stopFolderTasks();
		workspacePath = undefined;
		pageBeforeUpdate = undefined;
		saveSettings({ localFolder: folder });
	}
	return "chosen";
}

async function chooseFolder(): Promise<boolean> {
	const owner = window;
	if (!owner) return false;
	const picked = await pickLocalFolder(owner);
	if (window !== owner) return false;
	if (!picked) {
		showError(
			"The folder picker didn’t open. Try choosing a folder again.",
			"folder",
		);
		return false;
	}
	return picked === "chosen";
}

async function loadCloudflare(signIn = false) {
	const owner = window;
	const message = signIn
		? "Finish signing in in your browser"
		: "Getting Cloudflare setup ready";
	let page = setupPage;
	const progress = (text: string, detail?: string) => {
		if (window !== owner || setupPage !== page) return;
		showProgress(text, detail);
		page = setupPage;
	};
	let signedIn = false;
	try {
		progress("Getting Cloudflare setup ready");
		const runtime = await prepareRuntime(progress);
		if (window !== owner || setupPage !== page) return;
		progress(
			message,
			"This connects Cloudflare for chat in your local workspace.",
		);
		if (signIn) await signInToCloudflare(runtime);
		signedIn = signIn;
		const available = await cloudflareAccounts(runtime);
		if (window !== owner || setupPage !== page) return;
		accounts = available;
		if (!accounts.length)
			return showError(
				"No Cloudflare accounts are available to this sign-in. Choose an account with Workers AI access.",
				"cloudflare",
			);
		showPage(cloudflarePage(accounts));
	} catch (error) {
		const signedOut = cloudflareSignedOut(error);
		const detail = (error instanceof Error ? error.message : String(error))
			.replace(/\s+/g, " ")
			.slice(0, 500);
		log(
			`local: ${signIn && !signedIn ? "Cloudflare sign-in" : "reading Cloudflare accounts"} failed${signedOut ? " (signed out)" : ""}: ${detail}`,
		);
		if (window !== owner || setupPage !== page) return;
		if (error instanceof LocalStartError)
			return showError(error.message, "cloudflare", error.details);
		if (signIn && (!signedIn || signedOut))
			showError(
				"Cloudflare sign-in did not finish. Check your browser and try again.",
				"cloudflare",
			);
		else if (signedOut) showPage(cloudflarePage(accounts, true));
		else
			showError(
				"Tedix could not read your Cloudflare accounts. Try again in a moment.",
				"cloudflare",
			);
	}
}

async function openWorkspace(cloudflare: DemoCloudflare | null, chat = false) {
	if (busy) return;
	const folder = settings().localFolder;
	if (!chat && !folder) {
		if (!cloudflare) return void showHome();
		if (await chooseFolder()) void openWorkspace(cloudflare);
		return;
	}
	busy = true;
	accounts = [];
	hideWorkspace();
	startupMessage = "Getting Tedix ready on this Mac";
	startupDetail = undefined;
	showProgress(startupMessage);
	const progress = (message: string, detail?: string) => {
		startupMessage = message;
		startupDetail = detail;
		if (window && bundled) showProgress(message, detail);
	};
	try {
		if (chat) {
			const server = await findModelServer(settings().localModels?.modelKey);
			if (!server) return void showHome();
			await startBundledLocal(progress, { port: server.port, ids: server.ids });
			workspacePath = "/chat";
		} else if (folder) {
			workspacePath = await startLocalWorkspace(
				folder,
				cloudflare,
				progress,
				(path) => {
					window?.show();
					void workspace?.webContents
						.loadURL(workspaceOrigin() + path)
						.catch(() => {});
				},
				redrawToolbar,
			);
		}
		if (window && bundled) loadWorkspace();
	} catch (error) {
		if (window && bundled)
			showError(
				error instanceof LocalStartError
					? error.message
					: cloudflare
						? "Check that your Cloudflare account has Workers AI access and the gateway name is correct, then try again."
						: chat
							? "Check that your local model server is running, then try again."
							: "Check that the folder is still available, or choose another folder in Options.",
				cloudflare ? "cloudflare" : chat ? "chat" : "start",
				error instanceof LocalStartError
					? error.details
					: error instanceof Error
						? error.message
						: undefined,
			);
	} finally {
		busy = false;
	}
}

function handleAction(url: URL) {
	switch (url.host) {
		case "back":
			window?.close();
			break;
		case "update":
			clickUpdate();
			break;
		case "notices-on":
		case "notices-later":
			answerNotifications(url.host === "notices-on");
			redrawToolbar();
			break;
		case "choose":
			void showHome();
			break;
		case "advanced":
			void showHome(true);
			break;
		case "chat":
			void openWorkspace(null, true);
			break;
		case "start":
			void openWorkspace(null);
			break;
		case "reload":
			if (bundledLocalRunning() && workspacePath) loadWorkspace();
			else void openWorkspace(null);
			break;
		case "folder":
			void chooseFolder().then((chosen) => {
				if (chosen) void openWorkspace(null);
			});
			break;
		case "ports":
		case "models": {
			const ports = {
				ollama: localModelProviders.ollama.port,
				lmstudio: localModelProviders.lmstudio.port,
				compatible: localModelProviders.compatible.port,
			} as Record<keyof typeof localModelProviders, number>;
			const modelKey = url.searchParams.get("model") ?? "";
			for (const name of Object.keys(ports) as (keyof typeof ports)[]) {
				const port =
					url.host === "ports"
						? Number(url.searchParams.get(name))
						: (settings().localModels?.ports?.[name] ?? ports[name]);
				if (!validModelPort(port)) return;
				ports[name] = port;
			}
			try {
				saveSettings({ localModels: { ports, modelKey } });
			} catch {
				showError(
					"Couldn’t save your model settings. Check the available space on this Mac.",
					"reload",
				);
				return;
			}
			if (url.host === "ports") void showHome(true);
			else void openWorkspace(null, true);
			break;
		}
		case "keys":
			void showKeys();
			break;
		case "key-save": {
			const provider = url.searchParams.get("provider");
			const key = url.searchParams.get("key")?.trim() ?? "";
			if (provider === "anthropic" || provider === "openai")
				void saveKey(provider, key);
			break;
		}
		case "key-remove": {
			const provider = url.searchParams.get("provider");
			if (provider === "anthropic" || provider === "openai")
				void removeKeychainKey(provider).then((removed) =>
					showKeys(
						removed
							? `Removed your ${apiKeyLabel(provider)} from this Mac.`
							: "The Keychain didn’t remove the key. Remove it in Keychain Access.",
					),
				);
			break;
		}
		case "cloudflare":
			void loadCloudflare();
			break;
		case "cloudflare-sign-in":
			void loadCloudflare(true);
			break;
		case "cloudflare-start": {
			const accountId = url.searchParams.get("account") ?? "";
			const gateway = url.searchParams.get("gateway")?.trim() ?? "";
			if (
				!accounts.some(({ id }) => id === accountId) ||
				(gateway && !/^[a-z0-9-]{1,64}$/.test(gateway))
			)
				return;
			void openWorkspace({ accountId, gateway });
			break;
		}
	}
}

let presenting = false;

function layOutWorkspace() {
	if (!window || !workspace) return;
	const { width, height } = window.getContentBounds();
	// Slides fill the whole screen, without the app's own bar.
	const y = bundled && !presenting ? toolbarHeight : 0;
	workspace.setBounds({ x: 0, y, width, height: Math.max(0, height - y) });
}

function drawToolbar(bar: NonNullable<typeof toolbar>) {
	const body = workspaceToolbar(
		workspacePath === "/chat" ? undefined : settings().localFolder,
		bar.chat,
		update,
		askingNotifications(),
	);
	// Loading the bar again would take the keyboard from the open file.
	if (toolbar && toolbar.page === setupPage) {
		void window?.webContents
			.executeJavaScript(`document.body.innerHTML = ${JSON.stringify(body)}`)
			.catch(() => {});
	} else showPage(body);
	bar.page = setupPage;
	toolbar = bar;
}

/** Shows the update entry in the bar, and what a click on it does. */
export function showLocalUpdate(view: LocalUpdate, click: () => void): void {
	clickUpdate = click;
	// Screen readers read out each change, so it leaves out the running percent.
	const text = view.text.replace(/\s*\d+%$/, "");
	if (view.kind === update.kind && text === update.text) return;
	update = { kind: view.kind, text, label: view.label };
	redrawToolbar();
}

function redrawToolbar() {
	if (window && toolbar?.page === setupPage) drawToolbar(toolbar);
}

/** The bar above the workspace, which says when a local model takes most of the memory. */
function showToolbar() {
	const inference = demoInference();
	const bar = { chat: "", page: "" };
	const show = (chat: string) => {
		bar.chat = chat;
		drawToolbar(bar);
	};
	if (!inference || !("port" in inference))
		return show(
			inference ? "Cloudflare chat is on" : "Chat is off in this workspace",
		);
	const { port, ids } = inference;
	show("Chat uses a model on this Mac");
	const ollama =
		settings().localModels?.ports?.ollama ?? localModelProviders.ollama.port;
	if (port !== ollama) return;
	let warned = false;
	const check = async () => {
		const heavy = Boolean(await ollamaMemoryNotice(port, ids.slice(0, 1)));
		// Another page is open now, or the bar already says this.
		if (toolbar !== bar || setupPage !== bar.page || heavy === warned) return;
		warned = heavy;
		show(
			heavy
				? "Local model can use most of this Mac’s memory (see Options)"
				: "Chat uses a model on this Mac",
		);
	};
	void check();
	memoryCheck = setInterval(() => void check(), MEMORY_CHECK_MS);
}

/** Brings the workspace's window forward with this chat in it. */
function showChat(page: string) {
	window?.show();
	window?.focus();
	const contents = workspace?.webContents;
	if (contents && !showsChat(contents.getURL(), page))
		void contents.loadURL(page).catch(() => {});
}

/** Only pages of the workspace open here; one chat may get its own window. */
function keepInside(
	contents: Electron.WebContents,
	inside: (url: string) => boolean,
) {
	const guard = (event: Electron.Event, url: string) => {
		if (!inside(url)) event.preventDefault();
	};
	contents.on("will-navigate", guard);
	contents.on("will-redirect", guard);
	contents.setWindowOpenHandler(({ url, frameName }) => {
		if (isSpeakerWindow({ url, frameName }, contents.getURL(), inside))
			return allowSpeakerWindow();
		const chat = chatReturnPage(url, contents.getURL(), inside);
		if (chat) showChat(chat);
		else if (isChatPopOut(url, contents.getURL(), inside))
			return allowChatWindow();
		else if (inside(url)) void contents.loadURL(url).catch(() => {});
		return { action: "deny" };
	});
	contents.on("did-create-window", (chat, details) => {
		if (isSpeakerWindow(details, contents.getURL(), inside))
			return lockSpeakerWindow(chat.webContents);
		keepInside(chat.webContents, inside);
		chat.webContents.setUserAgent(contents.getUserAgent());
		chatWindows.add(chat);
		windowState.chatWindows.add(chat);
		saveBeforeClose(chat);
		chat.once("closed", () => {
			chatWindows.delete(chat);
			windowState.chatWindows.delete(chat);
		});
	});
}

function loadWorkspace() {
	if (!window) return;
	hideWorkspace();
	if (bundled) showToolbar();
	const view = new WebContentsView({
		webPreferences: {
			session: session.fromPartition(PARTITION),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
		},
	});
	workspace = view;
	window.contentView.addChildView(view);
	layOutWorkspace();
	const contents = view.webContents;
	const present = (on: boolean) => {
		if (workspace !== view) return;
		presenting = on;
		layOutWorkspace();
	};
	present(false);
	contents.on("enter-html-full-screen", () => present(true));
	contents.on("leave-html-full-screen", () => present(false));
	if (bundled)
		contents.setUserAgent(
			`${desktopUserAgent(contents.getUserAgent(), app.getVersion())} ${CHAT_WINDOW_MARKS}`,
		);
	const opened = workspaceOrigin();
	const inside = (url: string) => localPageAllowed(url, opened);
	if (process.platform === "darwin") {
		const stopDock = startDesktopBrowser(
			{ mainWindow: window, os: view },
			log,
			{
				enableAgentSocket: false,
				allowsPage: inside,
			},
		);
		if (stopDock) contents.once("destroyed", stopDock);
	}
	keepInside(contents, inside);
	contents.on("did-fail-load", (_event, code, _name, url, isMainFrame) => {
		if (workspace !== view || !isMainFrame || code === -3 || !inside(url))
			return;
		hideWorkspace();
		if (!bundled) {
			showPage(
				`<main><h1>Couldn’t open the local workspace</h1><p>Check that it’s running, then use View → Reload.</p></main>`,
			);
			return;
		}
		showError(
			"The local workspace didn’t load. Try reloading it or choose another folder.",
			"reload",
		);
	});
	const page = bundled ? (workspacePath ?? "/workspaces") : "/chat";
	const before = bundled ? pageBeforeUpdate : undefined;
	pageBeforeUpdate = undefined;
	void contents
		.loadURL(before ? samePage(before, opened) : opened + page)
		.catch(() => {});
}

/** A page saved before a restart, on the port the workspace has now. */
function samePage(page: string, on: string): string {
	const url = new URL(page);
	url.port = new URL(on).port;
	return url.href;
}

/** The page open in the workspace on this Mac, to show again after an update. */
export function openLocalPage(): string | undefined {
	const page = bundled ? workspace?.webContents.getURL() : undefined;
	return page && localPageAllowed(page, workspaceOrigin()) ? page : undefined;
}

/** Shows this page, instead of the folder's Tasks, when the workspace opens. */
export function reopenLocalPage(page: string | undefined): void {
	const saved = page ? URL.parse(page) : null;
	if (saved && localPageAllowed(saved.href, saved.origin))
		pageBeforeUpdate = saved.href;
}

export function reloadLocalTedix(focused: BaseWindow | undefined): boolean {
	if (!window || window !== focused || window.isDestroyed()) return false;
	if (workspace) void reloadSaved(workspace.webContents, false);
	else if (!bundled) loadWorkspace();
	else if (!busy) void showHome();
	return true;
}

/** Local content runs in its own session, below the trusted controls. */
export function openLocalTedix(
	args: readonly string[] = [],
	onReturn?: () => void,
	start?: "workspace" | "cloudflare" | "chat",
): void {
	const chat = start === "chat" || args.includes("--local-model");
	const requested = localOrigin(args);
	if (requested === null) {
		dialog.showErrorBox(
			"Invalid local port",
			"Use --local for port 3030, or --local=PORT with a port from 1 to 65535.",
		);
		return;
	}
	const next = requested ?? defaultLocalOrigin;
	const useBundle = requested === undefined && bundledLocalAvailable();
	const redraw = next !== origin || useBundle !== bundled;
	const inference = demoInference();
	const alreadyInChat =
		chat &&
		workspace &&
		(!useBundle || (inference && "port" in inference)) &&
		URL.parse(workspace.webContents.getURL())?.pathname === "/chat";
	origin = next;
	bundled = useBundle;
	if (onReturn) returnToSetup = onReturn;
	if (!guarded) {
		guarded = true;
		session
			.fromPartition(PARTITION)
			.webRequest.onBeforeRequest(({ url }, reply) =>
				reply({ cancel: !localRequestAllowed(url) }),
			);
	}
	if (!window || window.isDestroyed()) {
		window = new BrowserWindow({
			title: bundled ? "Tedix on this Mac" : "Tedix Local",
			width: 1120,
			height: 820,
			minWidth: 610,
			// The first click from a browser tab acts here.
			acceptFirstMouse: true,
			webPreferences: {
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
		windowState.localWindow = window;
		const contents = window.webContents;
		contents.setWindowOpenHandler(() => ({ action: "deny" }));
		contents.on("will-navigate", (event, url) => {
			event.preventDefault();
			const target = URL.parse(url);
			if (
				bundled &&
				target?.protocol === actionOrigin &&
				contents.getURL() === setupPage
			)
				handleAction(target);
		});
		window.on("resize", layOutWorkspace);
		window.on("close", hideWorkspace);
		window.on("closed", () => {
			window = undefined;
			windowState.localWindow = undefined;
			accounts = [];
			const back = returnToSetup;
			returnToSetup = undefined;
			if (bundled) back?.();
		});
	} else if (!redraw && ((!onReturn && !chat) || alreadyInChat)) {
		window.show();
		window.focus();
		return;
	}
	void app.dock?.show();
	if (bundled && busy) showProgress(startupMessage, startupDetail);
	else if (bundled && chat) void openWorkspace(null, true);
	else if (bundled && start === "cloudflare") void loadCloudflare();
	else if (bundled && start === "workspace")
		if (bundledLocalRunning() && workspacePath) loadWorkspace();
		else void openWorkspace(null);
	else if (bundled && (!bundledLocalRunning() || onReturn)) void showHome();
	else loadWorkspace();
	window.show();
	window.focus();
}
