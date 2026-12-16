import {
	app,
	type BaseWindow,
	BrowserWindow,
	dialog,
	session,
	WebContentsView,
} from "electron";
import { basename } from "node:path";
import { harnessTarget } from "./harness-target";
import { discoverLocalModels } from "./local-model-scan";
import { openLocalModelChat } from "./local-model-window";
import {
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
	type DemoCloudflare,
	signInToCloudflare,
	LocalStartError,
	startBundledLocal,
} from "./local-service";
import {
	type ApiKeyProvider,
	apiKeyLabel,
	findApiKeySources,
	keychainAvailable,
	keychainKey,
	keychainProviders,
	keyHint,
	removeKeychainKey,
	saveKeychainKey,
} from "./local-api-keys";
import {
	folderWorkspacePath,
	openFolderWorkspace,
	runFolderTasks,
	type TaskSource,
} from "./local-tasks";
import { log } from "./log";
import { saveSettings, settings } from "./setup-runtime";

const PARTITION = "persist:tedix-local";
const demoOrigin = "http://localhost:3030";
const actionOrigin = "tedix-local:";
const toolbarHeight = 52;
let window: BrowserWindow | undefined;
let workspace: WebContentsView | undefined;
let origin = demoOrigin;
let guarded = false;
let bundled = false;
let setupPage = "";
let busy = false;
let startupMessage = "";
let accounts: CloudflareAccount[] = [];
let returnToSetup: (() => void) | undefined;
/** The open folder's workspace page, once it is ready. */
let workspacePath: string | undefined;
/** Stops the runner of the open folder's tasks. */
let folderTasks: AbortController | undefined;

function escape(text: string): string {
	return text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;");
}

function action(name: string, label: string, primary = false) {
	return `<a class="${primary ? "primary" : ""}" href="${actionOrigin}//${name}">${label}</a>`;
}

function showPage(body: string) {
	const html = `<!doctype html><meta charset="utf-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action tedix-local:">
		<meta name="viewport" content="width=device-width, initial-scale=1">
		<title>Tedix on this Mac</title><style>
		:root{color-scheme:light dark}
		body{margin:0;font:15px/1.5 system-ui;color:CanvasText;background:Canvas}
		main{max-width:38rem;margin:10vh auto;padding:0 1.5rem;overflow-wrap:anywhere}
		h1{font-size:2rem;line-height:1.17;letter-spacing:-.03em;margin:0 0 .6rem}
		p{margin:.5rem 0 1.15rem}
		a,button{display:inline-block;padding:.5rem .8rem;border:1px solid color-mix(in srgb,CanvasText 24%,Canvas);border-radius:.6rem;text-decoration:none;color:CanvasText;background:Canvas;font:inherit;font-weight:600;cursor:pointer}
		a.primary,button.primary{color:white;background:#3c50c9;border-color:#3c50c9}
		a:focus-visible,button:focus-visible,select:focus-visible,input:focus-visible{outline:2px solid #5267ea;outline-offset:3px}
		nav,.actions{display:flex;gap:.55rem;align-items:center;flex-wrap:wrap}
		nav{height:52px;box-sizing:border-box;padding:0 12px;border-bottom:1px solid color-mix(in srgb,CanvasText 20%,Canvas)}
		nav{flex-wrap:nowrap}
		nav span{margin-right:auto;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis} nav a{padding:.26rem .6rem;flex:none}
		label{display:grid;gap:.25rem;margin:.75rem 0}
		input,select{padding:.45rem;font:inherit;background:Canvas;color:CanvasText;border:1px solid color-mix(in srgb,CanvasText 35%,Canvas);border-radius:.4rem}
		.track{height:5px;border-radius:8px;overflow:hidden;background:color-mix(in srgb,#5368ec 24%,Canvas);margin:1.25rem 0}
		.track::before{content:"";display:block;width:35%;height:100%;background:#5368ec;border-radius:8px;animation:sweep 1.65s ease-in-out infinite alternate}
		@keyframes sweep{to{transform:translateX(186%)}}
		@media(prefers-reduced-motion:reduce){.track::before{animation:none}}
		</style>${body}`;
	setupPage = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
	void window?.loadURL(setupPage).catch(() => {});
}

function showProgress(
	message: string,
	detail = "Tedix on this Mac can take a few minutes to open the first time.",
) {
	showPage(
		`<main><h1>Opening Tedix on this Mac</h1><div role="status"><p>${escape(message)}…</p><div class="track" aria-hidden="true"></div><p>${escape(detail)}</p></div>${action("back", "Back to setup")}</main>`,
	);
}

function showError(
	message: string,
	retry: "start" | "reload" | "folder" | "cloudflare",
) {
	hideWorkspace();
	showPage(
		`<main><h1>Couldn’t open Tedix on this Mac</h1><p>${escape(message)}</p><div class="actions">${action(retry, "Try again", true)}${action("choose", "Folder options")}${action("back", "Back to setup")}</div></main>`,
	);
}

function hideWorkspace() {
	if (!workspace) return;
	window?.contentView.removeChildView(workspace);
	workspace.webContents.close();
	workspace = undefined;
}

async function showHome() {
	hideWorkspace();
	accounts = [];
	const owner = window;
	const folder = settings().localFolder;
	const render = (message: string) =>
		showPage(`<main><h1>${folder ? "Folder options" : "Choose a folder"}</h1>
		<p>Each folder has its own workspace on this Mac. For a first try, create an empty folder in the next window.</p>
		<p>In <strong>Tasks</strong>, try “Draft a checklist for my next trip.” Under <strong>Run with</strong>, keep <strong>Me</strong> to save it for yourself or choose an agent. Choose <strong>Post task</strong>, then <strong>Accept task</strong> to start the agent.</p>
		<p>${folder ? `Folder: <strong>${escape(folder)}</strong>` : "No folder chosen yet."}</p>
		<p role="status">${escape(message)}</p>
		<div class="actions">${folder ? action("start", `Open ${escape(basename(folder) || folder)}`, true) : ""}${action("folder", folder ? "Choose another folder" : "Choose a folder", !folder)}${action("models", "Chat on this Mac")}${keychainAvailable ? action("keys", "API keys") : ""}${action("choose", "Check again")}${action("cloudflare", "Connect Cloudflare")}${action("back", "Back to setup")}</div></main>`);
	render("Looking for agents and models on this Mac…");
	const page = setupPage;
	const server = await findModelServer();
	const sources = await taskSources(server);
	if (window !== owner || setupPage !== page) return;
	const unavailable = !server && settings().localModels?.modelKey;
	render(
		(unavailable
			? "Your last model is unavailable. Choose a model in Chat on this Mac, then check again. "
			: "") +
			(sources.length
				? `Also found on this Mac: ${sources.map(({ label }) => label).join(", ")}.`
				: "Choose Me to save a task for yourself. To see more choices, open an agent app and sign in or start a local model."),
	);
}

const KEY_PROVIDERS: ApiKeyProvider[] = ["anthropic", "openai"];

/**
 * The API keys saved in this Mac's Keychain, and a form to add one. A key
 * entered here goes to its provider for a check and then to the Keychain;
 * Tedix shows only its last four characters.
 */
async function showKeys(message = "") {
	hideWorkspace();
	const owner = window;
	const saved: string[] = [];
	for (const provider of await keychainProviders()) {
		const key = await keychainKey(provider);
		if (key)
			saved.push(
				`<li>${escape(apiKeyLabel(provider))} ${escape(keyHint(key))} ${action(`key-remove?provider=${provider}`, "Remove")}</li>`,
			);
	}
	if (window !== owner) return;
	showPage(`<main><h1>API keys on this Mac</h1>
		<p>Tasks on this Mac can run on your own Anthropic or OpenAI key. Tedix keeps the key in this Mac’s Keychain, not in a file, and sends it only to its provider.</p>
		<p>When you sign in to Tedix, you can choose to move your keys to your organization or keep them on this Mac.</p>
		${saved.length ? `<ul>${saved.join("")}</ul>` : "<p>No keys saved yet.</p>"}
		<p role="status">${escape(message)}</p>
		<form action="${actionOrigin}//key-save">
			<label>Provider<select name="provider">${KEY_PROVIDERS.map((provider) => `<option value="${provider}">${escape(apiKeyLabel(provider))}</option>`).join("")}</select></label>
			<label>API key<input name="key" type="password" autocomplete="off" required minlength="20" maxlength="400"></label>
			<div class="actions"><button class="primary" type="submit">Check and save key</button>${action("choose", "Back to options")}</div>
		</form></main>`);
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
			`Saved your ${apiKeyLabel(provider)} in the Keychain. Open your folder again, then choose it under Run with in Tasks.`,
	);
}

async function chooseFolder(): Promise<boolean> {
	const owner = window;
	if (!owner) return false;
	const current = settings().localFolder;
	// macOS shows the message, not the title, and would start in Downloads.
	const result = await dialog
		.showOpenDialog(owner, {
			title: "Choose a folder for Tedix on this Mac",
			message:
				"Choose the folder or repository that agents on this Mac work on. Its workspace and tasks stay on this Mac.",
			buttonLabel: "Use folder",
			properties: ["openDirectory", "createDirectory"],
			defaultPath: current ?? app.getPath("home"),
		})
		.catch(() => undefined);
	if (window !== owner) return false;
	if (!result) {
		showError(
			"The folder picker didn’t open. Try choosing a folder again.",
			"folder",
		);
		return false;
	}
	const folder = result.filePaths[0];
	if (result.canceled || !folder) return false;
	if (folder !== current) {
		stopFolderTasks();
		workspacePath = undefined;
		saveSettings({ localFolder: folder });
	}
	return true;
}

function stopFolderTasks() {
	folderTasks?.abort();
	folderTasks = undefined;
}

function selectCloudflare(signedOut = false) {
	const title = "Use Cloudflare for chat";
	const notice =
		"Chat requests send prompts and any content used for the reply to Cloudflare. Cloudflare may charge your account for these requests.";
	const back = action("choose", "Back to options");
	const form = signedOut
		? `<p>Sign in to your Cloudflare account in your browser, then come back here.</p><div class="actions">${action("cloudflare-sign-in", "Sign in to Cloudflare", true)}${back}</div>`
		: `<form action="${actionOrigin}//cloudflare-start">
			<label>Cloudflare account<select name="account" required>${accounts.map(({ id, name }) => `<option value="${id}">${escape(name)}</option>`).join("")}</select></label>
			<label>AI Gateway name (optional)<input name="gateway" maxlength="64" pattern="[a-z0-9\\-]{1,64}" placeholder="For example, default"></label>
			<p>Leave the gateway blank to use Workers AI directly. AI Gateway limits and logging only apply when you choose a gateway.</p>
			<div class="actions"><button class="primary" type="submit">Enable billable chat</button>${back}</div>
		</form>`;
	showPage(`<main><h1>${title}</h1><p>${notice}</p>${form}</main>`);
}

async function loadCloudflare(signIn = false) {
	const owner = window;
	const message = signIn
		? "Finish signing in in your browser"
		: "Getting Cloudflare setup ready";
	showProgress(
		message,
		"This connects Cloudflare for chat in your local workspace.",
	);
	const page = setupPage;
	let signedIn = false;
	try {
		if (signIn) await signInToCloudflare();
		signedIn = signIn;
		const available = await cloudflareAccounts();
		if (window !== owner || setupPage !== page) return;
		accounts = available;
		if (!accounts.length)
			return showError(
				"No Cloudflare accounts are available to this sign-in. Choose an account with Workers AI access.",
				"cloudflare",
			);
		selectCloudflare();
	} catch (error) {
		const signedOut = cloudflareSignedOut(error);
		const detail = (error instanceof Error ? error.message : String(error))
			.replace(/\s+/g, " ")
			.slice(0, 500);
		log(
			`local: ${signIn && !signedIn ? "Cloudflare sign-in" : "reading Cloudflare accounts"} failed${signedOut ? " (signed out)" : ""}: ${detail}`,
		);
		if (window !== owner || setupPage !== page) return;
		if (signIn && (!signedIn || signedOut))
			showError(
				"Cloudflare sign-in did not finish. Check your browser and try again.",
				"cloudflare",
			);
		else if (signedOut) selectCloudflare(true);
		else
			showError(
				"Tedix could not read your Cloudflare accounts. Try again in a moment.",
				"cloudflare",
			);
	}
}

async function findModelServer() {
	const preferred = settings().localModels?.modelKey;
	const servers = (await discoverLocalModels()).filter(({ ids }) => ids.length);
	const preferredServer = servers.find(({ provider, port, ids }) =>
		ids.some((id) => `${provider}:${port}:${id}` === preferred),
	);
	// Accepted local-model tasks must not switch servers when a saved model disappears.
	const server = preferred ? preferredServer : servers[0];
	if (!server) return null;
	const { port, provider, label, ids } = server;
	const first = ids.find((id) => `${provider}:${port}:${id}` === preferred);
	return {
		provider,
		label,
		port,
		ids: (first ? [first, ...ids.filter((id) => id !== first)] : ids).slice(
			0,
			256,
		),
	};
}

/** The agents on this Mac that can run the folder's tasks. */
async function taskSources(
	server: Awaited<ReturnType<typeof findModelServer>>,
): Promise<TaskSource[]> {
	const sources: TaskSource[] = [];
	const model = server?.ids[0];
	if (server && model)
		sources.push({
			executor: "local-model",
			label: `${model.slice(0, 80)} in ${server.label}`,
			provider: server.provider,
			port: server.port,
			model,
		});
	for (const [host, executor, label] of [
		["claude", "claude-code", "Claude Code"],
		["codex", "codex", "Codex"],
		["opencode", "opencode", "OpenCode"],
	] as const) {
		const { command } = harnessTarget(host);
		if (command)
			sources.push({ executor, label: `${label} on this Mac`, command });
	}
	sources.push(...(await findApiKeySources()));
	return sources;
}

async function openWorkspace(cloudflare: DemoCloudflare | null) {
	if (busy) return;
	const folder = settings().localFolder;
	if (!folder) {
		// The first open asks for a folder on its own page, not a bare file panel.
		if (!cloudflare) return void showHome();
		if (await chooseFolder()) void openWorkspace(cloudflare);
		return;
	}
	busy = true;
	accounts = [];
	hideWorkspace();
	startupMessage = "Getting Tedix ready on this Mac";
	showProgress(startupMessage);
	const progress = (message: string) => {
		startupMessage = message;
		if (window && bundled) showProgress(message);
	};
	try {
		const server = await findModelServer();
		await startBundledLocal(
			progress,
			cloudflare ?? (server && { port: server.port, ids: server.ids }),
		);
		progress(`Opening the workspace for ${basename(folder) || folder}`);
		const sources = await taskSources(server);
		const saved = settings().localFolders?.[folder];
		const target = await openFolderWorkspace(folder, sources, saved);
		saveSettings({
			localFolders: { ...settings().localFolders, [folder]: target },
		});
		stopFolderTasks();
		folderTasks = new AbortController();
		runFolderTasks(folder, target, sources, folderTasks.signal);
		workspacePath = folderWorkspacePath(target);
		if (window && bundled) loadWorkspace();
	} catch (error) {
		if (window && bundled)
			showError(
				error instanceof LocalStartError
					? error.message
					: cloudflare
						? "Check that your Cloudflare account has Workers AI access and the gateway name is correct, then try again."
						: "Check that the folder is still available. You can also choose another folder in Folder options.",
				cloudflare ? "cloudflare" : "start",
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
		case "choose":
			void showHome();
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
		case "models":
			openLocalModelChat();
			break;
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

function layOutWorkspace() {
	if (!window || !workspace) return;
	const { width, height } = window.getContentBounds();
	const y = bundled ? toolbarHeight : 0;
	workspace.setBounds({ x: 0, y, width, height: Math.max(0, height - y) });
}

function loadWorkspace() {
	if (!window) return;
	if (bundled) {
		const inference = demoInference();
		const chat = !inference
			? "Chat is off in this workspace"
			: "port" in inference
				? "Chat uses a model on this Mac"
				: "Cloudflare chat is on";
		const folder = settings().localFolder;
		const name = folder ? escape(basename(folder) || folder) : "";
		showPage(
			`<nav><span>On this Mac${name ? ` · ${name}` : ""} · ${chat}</span>${action("folder", "Change folder")}${action("models", "Chat on this Mac")}${action("choose", "Options")}${action("back", "Back to setup")}</nav>`,
		);
	}
	hideWorkspace();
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
	if (bundled)
		contents.setUserAgent(
			`${contents.getUserAgent()} TedixDesktop/${app.getVersion()}`,
		);
	const inside = (url: string) => localPageAllowed(url, origin);
	const guard = (event: Electron.Event, url: string) => {
		if (!inside(url)) event.preventDefault();
	};
	contents.on("will-navigate", guard);
	contents.on("will-redirect", guard);
	contents.setWindowOpenHandler(({ url }) => {
		if (inside(url)) void contents.loadURL(url).catch(() => {});
		return { action: "deny" };
	});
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
	void contents.loadURL(origin + page).catch(() => {});
}

export function reloadLocalTedix(focused: BaseWindow | undefined): boolean {
	if (!window || window !== focused || window.isDestroyed()) return false;
	if (workspace) workspace.webContents.reloadIgnoringCache();
	else if (!bundled) loadWorkspace();
	else if (!busy) void showHome();
	return true;
}

/** Local content runs in its own session, below the trusted controls. */
export function openLocalTedix(
	args: readonly string[] = [],
	onReturn?: () => void,
	start?: "workspace" | "cloudflare",
): void {
	const requested = localOrigin(args);
	if (requested === null) {
		dialog.showErrorBox(
			"Invalid local port",
			"Use --local for port 3030, or --local=PORT with a port from 1 to 65535.",
		);
		return;
	}
	const next = requested ?? demoOrigin;
	const useBundle = requested === undefined && bundledLocalAvailable();
	const redraw = next !== origin || useBundle !== bundled;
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
			webPreferences: {
				contextIsolation: true,
				nodeIntegration: false,
				sandbox: true,
			},
		});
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
			accounts = [];
			const back = returnToSetup;
			returnToSetup = undefined;
			if (bundled) back?.();
		});
	} else if (!redraw && !onReturn) {
		window.show();
		window.focus();
		return;
	}
	void app.dock?.show();
	if (bundled && busy) showProgress(startupMessage);
	else if (bundled && start === "cloudflare") void loadCloudflare();
	else if (bundled && start === "workspace")
		if (bundledLocalRunning() && workspacePath) loadWorkspace();
		else void openWorkspace(null);
	else if (bundled && (!bundledLocalRunning() || onReturn)) void showHome();
	else loadWorkspace();
	window.show();
	window.focus();
}
