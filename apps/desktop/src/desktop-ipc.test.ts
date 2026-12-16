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
mock.module("electron", () => ({
	app: { on: () => {} },
	BrowserWindow: {},
	clipboard: {},
	dialog: {},
	ipcMain: {
		handle: (channel: string, handler: SetHandler) => {
			if (channel === "set") setRunner = handler;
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
const refresh = mock(async () => {});
const matchOpenAtLogin = mock(() => {});
const startRunnersIfStopped = mock(async () => {});
const agreeToStop = mock(async () => true);

registerDesktopIpc({
	panel: { notes: {}, refresh },
	runners: { matchOpenAtLogin, startRunnersIfStopped, agreeToStop },
	windows: { fromLocalPage: () => {} },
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
