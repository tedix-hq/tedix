/**
 * The app's own window for bringing sign-ins over from another browser. Only
 * the person at this Mac reaches it: its messages live on this one window, so
 * no web page, tedi, machine tool or socket request can start an import or
 * read what it found.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow, session, shell } from "electron";
import { type Choice, signInImport } from "./sign-in-import";
import { keychain } from "./sign-in-keychain";
import { hasChrome } from "./sign-in-sources";

/** The one profile an import writes to: the person's Default tabs. */
export const DEFAULT_TAB_PARTITION = "persist:tedix-person-browser";

/** Only macOS keeps browser sign-ins where this can read them. */
export const canImportSignIns = process.platform === "darwin";

export const signInLabel = () =>
	`Bring my sign-ins from ${hasChrome(homedir()) ? "Chrome" : "another browser"}…`;

export const signIns = () =>
	signInImport({
		home: homedir(),
		record: join(app.getPath("userData"), "imported-sign-ins.json"),
		cookies: () => session.fromPartition(DEFAULT_TAB_PARTITION).cookies,
		readKey: (service, account) => keychain.read(service, account),
	});

let open: BrowserWindow | undefined;

export const signInWindow = () => open;

const isChoice = (value: unknown): value is Choice =>
	typeof (value as Choice | undefined)?.source === "string" &&
	typeof (value as Choice).profile === "string";

export function openSignInWindow(parent?: BrowserWindow) {
	if (!canImportSignIns) return;
	if (open) return open.focus();
	const root = app.getAppPath();
	const window = new BrowserWindow({
		parent: parent && !parent.isDestroyed() ? parent : undefined,
		width: 520,
		height: 640,
		minWidth: 420,
		minHeight: 480,
		title: "Bring your sign-ins",
		fullscreenable: false,
		webPreferences: {
			preload: join(root, "out/sign-in-preload.cjs"),
			contextIsolation: true,
			nodeIntegration: false,
			sandbox: true,
			partition: "tedix-sign-in-import",
		},
	});
	open = window;
	window.once("closed", () => (open = undefined));
	const contents = window.webContents;
	contents.on("will-navigate", (event) => event.preventDefault());
	contents.setWindowOpenHandler(() => ({ action: "deny" }));
	const importer = signIns();
	let busy = false;
	function handle(channel: string, run: (...args: unknown[]) => unknown) {
		contents.ipc.handle(channel, (event, ...args) => {
			if (event.senderFrame !== contents.mainFrame)
				throw new Error("Not allowed");
			return run(...args);
		});
	}
	/** One at a time: two imports would write over each other's record. */
	async function alone<T>(run: () => Promise<T>) {
		if (busy) throw new Error("Busy");
		busy = true;
		try {
			return await run();
		} finally {
			busy = false;
		}
	}
	handle("browsers", () => ({
		browsers: importer.browsers(),
		imported: importer.imported(),
	}));
	handle("sites", (choice) =>
		isChoice(choice) ? importer.sites(choice) : { failure: "unreadable" },
	);
	handle("bring", (choice, picked) => {
		if (!isChoice(choice) || !Array.isArray(picked))
			return { failure: "unreadable" };
		return alone(() =>
			importer.bring(
				choice,
				picked.filter((site): site is string => typeof site === "string"),
			),
		);
	});
	handle("remove", () => alone(() => importer.remove()));
	handle("disk-access", () =>
		shell.openExternal(
			"x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
		),
	);
	handle("close", () => window.close());
	void window.loadFile(join(root, "sign-in-import.html"));
}
