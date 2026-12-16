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
let setTaskNotifications: (event: object, value: unknown) => void;
mock.module("electron", () => ({
	app: { on: () => {}, getPath: () => folder },
	BrowserWindow: {},
	clipboard: {},
	dialog: {},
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
	Notification: {},
	powerMonitor: {},
	screen: {},
	session: {},
	shell: {},
	WebContentsView: {},
}));
const shell = await import("./shell");
mock.module("./shell", () => ({ ...shell, configDir: () => folder }));

const { registerDesktopIpc } = await import("./desktop-ipc");
const { runnersPath } = await import("./runners-file");
const { settings } = await import("./setup-runtime");
const refresh = mock(async () => {});
const matchOpenAtLogin = mock(() => {});
const startRunnersIfStopped = mock(async () => {});
const agreeToStop = mock(async () => true);

registerDesktopIpc({
	panel: { notes: {}, refresh, publish: () => {} },
	runners: { matchOpenAtLogin, startRunnersIfStopped, agreeToStop },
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

beforeEach(() => {
	writeFileSync(runnersPath(), originalFile);
	for (const call of [
		refresh,
		matchOpenAtLogin,
		startRunnersIfStopped,
		agreeToStop,
	])
		call.mockClear();
});

test.each([
	["enabled", "false"],
	["enabled", undefined],
	["machineName", ""],
	["machineName", "   "],
	["machineName", "a".repeat(101)],
	["machineName", true],
	["machineWriteMode", "invalid"],
	["machineWriteMode", true],
])("set leaves the runner file unchanged for %s = %j", async (key, value) => {
	await setRunner({}, 0, key, value);

	expect(readFileSync(runnersPath(), "utf8")).toBe(originalFile);
	expect(startRunnersIfStopped).not.toHaveBeenCalled();
	expect(refresh).not.toHaveBeenCalled();
});

test.each([
	["enabled", false],
	["machineName", "a"],
	["machineName", "a".repeat(100)],
	["machineWriteMode", "allow"],
	["machineWriteMode", "off"],
])("set saves %s = %j", async (key, value) => {
	await setRunner({}, 0, key, value);

	expect(JSON.parse(readFileSync(runnersPath(), "utf8"))).toEqual({
		runners: [{ ...original, [key]: value }],
	});
	expect(startRunnersIfStopped).toHaveBeenCalledTimes(1);
	expect(refresh).toHaveBeenCalledTimes(1);
});
