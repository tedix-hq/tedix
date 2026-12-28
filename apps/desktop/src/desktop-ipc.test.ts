/// <reference types="bun-types" />
import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const folder = mkdtempSync(join(tmpdir(), "tedix-desktop-ipc-"));
afterAll(() => rmSync(folder, { recursive: true, force: true }));

type SetHandler = (
	event: object,
	index: number,
	key: string,
	value: unknown,
) => Promise<void>;
let setRunner: SetHandler;
// Electron makes macOS show its permission banner on this call.
const isSupported = mock(() => true);
let setTaskNotifications: (event: object, value: unknown) => void;
mock.module("electron", () => ({
	app: { on: () => {}, getPath: () => folder },
	BrowserWindow: {},
	clipboard: {},
	dialog: {},
	Menu: {},
	ipcMain: {
		handle: (
			channel: string,
			handler: SetHandler & typeof setTaskNotifications,
		) => {
			if (channel === "set") setRunner = handler;
			if (channel === "task-notifications") setTaskNotifications = handler;
		},
	},
	nativeImage: {},
	nativeTheme: {},
	net: {},
	Notification: { isSupported },
	powerMonitor: {},
	screen: {},
	session: {},
	shell: {},
	WebContentsView: {},
}));
mock.module("./local-mode", () => ({
	openLocalTedix: mock(),
	pickLocalFolder: mock(),
}));
const shell = await import("./shell");
mock.module("./shell", () => ({ ...shell, configDir: () => folder }));

const { registerDesktopIpc } = await import("./desktop-ipc");
const { runnersPath } = await import("./runners-file");
const { settings } = await import("./setup-runtime");
const { answerNotifications, askingNotifications, canNotify } =
	await import("./mac-notifications");
const startRunnersIfStopped = mock(async () => {});

registerDesktopIpc({
	panel: { notes: {}, refresh: async () => {}, publish: () => {} },
	runners: {
		matchOpenAtLogin: () => {},
		startRunnersIfStopped,
		agreeToStop: async () => true,
	},
	windows: { fromLocalPage: () => {} },
	clearTrayCount: () => {},
} as unknown as Parameters<typeof registerDesktopIpc>[0]);

const original = {
	workspace: "connect",
	organization: "org_example",
	executor: "codex",
	repo: "/example/repo",
	enabled: true,
	machineName: "Test Mac",
	machineWriteMode: "off",
};
const originalFile = JSON.stringify({ runners: [original] });

test("task notification settings keep legacy choices and persist attention-only", () => {
	const file = join(folder, "settings.json");
	writeFileSync(file, JSON.stringify({ taskNotifications: false }));
	setTaskNotifications({}, "invalid");
	expect(settings().taskNotifications).toBe(false);
	setTaskNotifications({}, "attention");
	expect(settings().taskNotifications).toBe("attention");
	setTaskNotifications({}, true);
	expect(settings().taskNotifications).toBe(true);
	setTaskNotifications({}, false);
	expect(settings().taskNotifications).toBe(false);
});

test.skipIf(process.platform !== "darwin")(
	"macOS is not asked about notifications until the person turns them on",
	() => {
		writeFileSync(join(folder, "settings.json"), "{}");
		expect(askingNotifications()).toBe(false);
		expect(canNotify()).toBe(false);
		expect(askingNotifications()).toBe(true);
		answerNotifications(false);
		expect(askingNotifications()).toBe(false);
		expect(canNotify()).toBe(false);
		expect(isSupported).not.toHaveBeenCalled();
		answerNotifications(true);
		expect(isSupported).toHaveBeenCalledTimes(1);
		expect(canNotify()).toBe(true);
	},
);

beforeEach(() => {
	writeFileSync(runnersPath(), originalFile);
	startRunnersIfStopped.mockClear();
});

test.each([
	["enabled", "false"],
	["enabled", undefined],
	["machineName", "   "],
	["machineName", "a".repeat(101)],
	["machineName", true],
	["machineWriteMode", "invalid"],
	["machineWriteMode", true],
])("set leaves the runner file unchanged for %s = %j", async (key, value) => {
	await setRunner({}, 0, key, value);

	expect(readFileSync(runnersPath(), "utf8")).toBe(originalFile);
	expect(startRunnersIfStopped).not.toHaveBeenCalled();
});

async function expectSaved(key: string, value: unknown) {
	await setRunner({}, 0, key, value);
	expect(JSON.parse(readFileSync(runnersPath(), "utf8"))).toEqual({
		runners: [{ ...original, [key]: value }],
	});
}

test.each([
	["enabled", false],
	["machineName", "a"],
	["machineName", "a".repeat(100)],
])("set saves %s = %j", expectSaved);

test("machine write access can be granted and revoked", async () => {
	await expectSaved("machineWriteMode", "allow");
	await expectSaved("machineWriteMode", "off");
});
