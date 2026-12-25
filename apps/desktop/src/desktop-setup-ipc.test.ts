/// <reference types="bun-types" />
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "tedix-desktop-setup-ipc-"));
const previousConfigDir = process.env.TEDIX_CONFIG_DIR;
process.env.TEDIX_CONFIG_DIR = folder;
afterAll(() => {
	if (previousConfigDir === undefined) delete process.env.TEDIX_CONFIG_DIR;
	else process.env.TEDIX_CONFIG_DIR = previousConfigDir;
	rmSync(folder, { recursive: true, force: true });
});

let setup: (event: object, action: string) => Promise<void>;
mock.module("electron", () => ({
	app: { on: () => {}, getPath: () => folder, getVersion: () => "1.0.0" },
	BrowserWindow: {},
	clipboard: {},
	dialog: {},
	Menu: {},
	ipcMain: {
		handle: (channel: string, handler: typeof setup) => {
			if (channel === "setup") setup = handler;
		},
	},
	nativeImage: {},
	nativeTheme: {},
	net: {},
	Notification: {},
	powerMonitor: {},
	screen: {},
	session: {},
	shell: {},
	WebContentsView: {},
}));

const { registerDesktopSetupIpc } = await import("./desktop-setup-ipc");
const { windowState } = await import("./desktop-window-state");
const { steps } = await import("./setup-runtime");

registerDesktopSetupIpc({
	panel: { notes: {}, refresh: async () => {}, publish: async () => {} },
	runners: { startTaskRunners: async () => {}, matchOpenAtLogin: () => {} },
	fromLocalPage: () => ({}),
	signIn: async () => {},
} as unknown as Parameters<typeof registerDesktopSetupIpc>[0]);

const logFile = join(folder, "tedix.log");
beforeEach(() => rmSync(logFile, { force: true }));

/** Clicks Link this Mac with Tedix OS open at `url`; returns the log. */
async function linkMac(
	url: string | undefined,
	executeJavaScript: () => Promise<unknown> = async () => {
		throw new Error("The page must not be asked");
	},
): Promise<string> {
	windowState.os = (url === undefined
		? undefined
		: {
				webContents: {
					isDestroyed: () => false,
					getURL: () => url,
					executeJavaScript,
				},
			}) as unknown as typeof windowState.os;
	await setup({}, "link-mac");
	return readFileSync(logFile, "utf8");
}

test.each([undefined, "https://example.com/"])(
	"a Link this Mac click with the page at %p logs why it was refused",
	async (url) => {
		const reason = "Open Tedix in this app and sign in first.";
		expect(await linkMac(url)).toContain(`link-mac: failed (${reason})`);
		expect(steps["link-mac"]?.error).toBe(reason);
	},
);

const deviceKey = `tdxdev_${"k".repeat(43)}`;
const opaque = "0123456789abcdef0123456789abcdef";
const refused = (message: string) => async () => ({
	ok: false,
	body: { json: { message } },
});

test.each([
	["a refusal", refused(`Not allowed for {"key":"${deviceKey}"}`)],
	["a short credential", refused("Not allowed. Bearer abc.secret")],
	[
		"a page error",
		async () => {
			throw new Error(`Not allowed {"session":"${opaque}"}`);
		},
	],
])("%s while linking is logged without its credential", async (_name, run) => {
	const text = await linkMac("https://os.tedix.dev/", run);
	expect(text).toContain("link-mac: failed (Not allowed");
	expect(text).not.toMatch(/tdxdev_|k{8}|abc\.secret|0123456789abcdef/);
	expect(steps["link-mac"]?.details).not.toMatch(
		/tdxdev_|k{8}|abc\.secret|0123456789abcdef/,
	);
});

test("a long failure is cut short in the log", async () => {
	const text = await linkMac("https://os.tedix.dev/", async () => {
		throw new Error("too long ".repeat(200));
	});
	for (const line of text.trim().split("\n"))
		expect(line.length).toBeLessThan(400);
});
