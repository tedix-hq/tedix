/// <reference types="bun-types" />
import { afterAll, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MenuItemConstructorOptions } from "electron";
import type { UpdateView } from "./api";
import type { SetupState } from "./setup-state";

// Updates only run on macOS; hosted tests run on Linux.
Object.defineProperty(process, "platform", { value: "darwin" });
const temp = mkdtempSync(join(tmpdir(), "tedix-update-flow-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
const installed = join(temp, "Tedix.app", "Contents", "MacOS");
mkdirSync(installed, { recursive: true });
const bytes = "release archive";
const sha256 = createHash("sha256").update(bytes).digest("hex");
let release: string | undefined;
const requests: string[] = [];
// What a build writes into the app. Another test file may have loaded the
// channel module already, so a global set here would come too late.
const channel = { ...(await import("./channel")) };
mock.module("./channel", () => ({
	...channel,
	desktopBuiltAt: "2026-12-27T09:00:00.000Z",
}));
let brokenDownload = false;
let hangBeforeHeaders = false;
let stalledDownload: ReadableStream<Uint8Array> | undefined;
let cliProblem: string | undefined;
let cli: SetupState["cli"] = {
	kind: "included",
	version: "1.0.0",
	canRestore: false,
};
let menuItems: MenuItemConstructorOptions[] = [];
const updateCli = mock(async (_idle?: () => Promise<boolean>) => {});
/** Whether an app on this Mac is switched on for tasks. */
let worksHere = true;
const showRestarting = mock(async () => {
	throw new Error("Could not start the installer");
});

let activeRuns = 1;
const trayShown = { title: "", tooltip: "" };
const image = {
	getSize: () => ({ width: 1024 }),
	crop: () => image,
	resize: () => image,
	toBitmap: () => Buffer.alloc(0),
	setTemplateImage: () => {},
};
const idleRunners = {
	running: false,
	paused: false,
	retrying: false,
	starting: false,
	problem: undefined as string | undefined,
};
let runners = idleRunners;
mock.module("electron", () => ({
	BaseWindow: class {},
	BrowserWindow: class {},
	ipcMain: {},
	screen: {},
	powerMonitor: { getSystemIdleTime: () => 301 },
	clipboard: {},
	dialog: {},
	session: {},
	WebContentsView: class {},
	Notification: class {},
	nativeImage: {
		createFromPath: () => image,
		createFromBitmap: () => image,
	},
	shell: {},
	Tray: class {
		on() {}
		setTitle(title: string) {
			trayShown.title = title;
		}
		setToolTip(tooltip: string) {
			trayShown.tooltip = tooltip;
		}
	},
	app: {
		getPath: (key: string) => (key === "exe" ? join(installed, "Tedix") : temp),
		getVersion: () => "1.0.0",
		getLocale: () => "en-US",
		isPackaged: true,
		isReady: () => true,
		on: () => {},
	},
	Menu: {
		buildFromTemplate: (items: MenuItemConstructorOptions[]) => {
			menuItems = items;
			return { items: [] };
		},
		setApplicationMenu: () => {},
	},
	nativeTheme: { shouldUseDarkColors: false },
	net: {
		fetch: async (url: string) => {
			requests.push(url);
			if (!release) return new Response("Offline", { status: 503 });
			if (url.endsWith("/latest.json"))
				return Response.json({ version: release });
			if (url.endsWith("/manifest.json"))
				return Response.json({
					version: release,
					assets: [
						{ name: `Tedix-${release}-darwin-${process.arch}.zip`, sha256 },
					],
				});
			if (hangBeforeHeaders) return new Promise<Response>(() => {});
			return new Response(
				stalledDownload ?? (brokenDownload ? "broken archive" : bytes),
			);
		},
	},
}));
const childProcess = await import("node:child_process");
mock.module("node:child_process", () => ({
	...childProcess,
	execFile: (
		file: string,
		args: string[],
		_options: unknown,
		callback: (error: Error | null) => void,
	) => {
		// Only unpacking makes files; the new app also runs once.
		if (!file.endsWith("ditto")) return callback(null);
		const contents = join(args[3]!, "Tedix.app", "Contents");
		mkdirSync(contents, { recursive: true });
		writeFileSync(join(contents, "Info.plist"), "");
		callback(null);
	},
}));
// Each mock keeps the real module, so a new export cannot stop this file loading.
const status = await import("./status");
mock.module("./status", () => ({
	...status,
	loadStatus: async () => ({
		cliFound: true,
		notes: [],
		runners: [],
		activeRuns,
	}),
}));
const realCli = await import("./cli");
mock.module("./cli", () => ({
	...realCli,
	cliProgress: () => ({ reloadedAt: 0 }),
	lookForCliUpdate: async () => {
		requests.push("command-line tool");
		return cliProblem;
	},
	noteUpdateClick: () => {},
	restartSupervisor: async () => ({ ok: true }),
	takeUpdateClick: () => undefined,
	updateCli,
}));
const desktopWindowState = await import("./desktop-window-state");
mock.module("./desktop-window-state", () => ({
	...desktopWindowState,
	tell: async () => 1,
	windowColour: () => "#fff",
	windowState: { mainWindow: { isVisible: () => true }, layoutMain: () => {} },
}));
const realSetupState = await import("./setup-state");
mock.module("./setup-state", () => ({
	...realSetupState,
	refreshSetup: async () => {},
	setupState: () => ({ cli }),
}));
const preferences = {};
const setupRuntime = await import("./setup-runtime");
mock.module("./setup-runtime", () => ({
	...setupRuntime,
	settings: () => preferences,
	saveSettings: (change: object) => Object.assign(preferences, change),
}));
const runnersFile = await import("./runners-file");
mock.module("./runners-file", () => ({
	...runnersFile,
	readRunnerFile: () => ({ entries: worksHere ? [{ enabled: true }] : [] }),
}));
mock.module("./local-mode", () => ({
	reloadLocalTedix: () => false,
}));
const runnerState = await import("./runner-state");
mock.module("./runner-state", () => ({
	...runnerState,
	runnersPaused: () => runners.paused,
	runnersProblem: () => (runners.running ? undefined : runners.problem),
	runnersRetrying: () => runners.retrying,
	runnersRunning: () => runners.running,
	runnersStarting: () => runners.starting,
	supervisorWatchesUpdates: () => true,
}));

const platform = { ...(await import("./platform")) };
const { createDesktopUpdates } = await import("./desktop-updates");
const { createDesktopMenu } = await import("./desktop-menu");
const { trayStatus } = await import("./tray-menu");
const { readyVersion } = await import("./update");

function testMenu(
	updates: ReturnType<typeof createDesktopUpdates>,
	restartState = { pending: false, error: "" },
) {
	const noop = () => {};
	const asyncNoop = async () => {};
	return createDesktopMenu({
		root: temp,
		getStatus: () => undefined,
		getAppSignIn: () => ({
			state: "unknown",
			name: "",
			email: "",
			waiting: false,
		}),
		openInputBar: noop,
		openMacVoice: noop,
		openSettings: noop,
		openSetup: noop,
		reopenTedix: noop,
		openOsPage: asyncNoop,
		getHelp: asyncNoop,
		pauseAsked: asyncNoop,
		pauseMachineTools: asyncNoop,
		restartRunners: asyncNoop,
		restartState,
		registerNewChatHotkey: noop,
		quitFrom: noop,
		zoomItems: () => [],
		updates,
	});
}

test("without sign-in, a version older than 14 days shows a reminder and asks nothing before the click", async () => {
	afterAll(() => setSystemTime());
	const asyncNoop = async () => {};
	let waits = true;
	let inLocalWindow: UpdateView | undefined;
	const updates = createDesktopUpdates({
		root: temp,
		localPage: {},
		quit: { source: "" },
		cloudWaits: () => waits,
		refreshMenu: () => {},
		showLocalUpdate: (view) => {
			inLocalWindow = view;
		},
		publish: asyncNoop,
		refresh: asyncNoop,
		openSettings: () => {},
		showRestarting,
		hideRestarting: () => {},
		waitForPage: asyncNoop,
		pageToReopen: () => undefined,
	});
	const shownAt = async (time: string) => {
		setSystemTime(new Date(time));
		await updates.checkForUpdates(false);
		updates.checkOnFocus();
		updates.publishUpdate();
		return inLocalWindow;
	};
	expect((await shownAt("2027-01-10T08:59:00Z"))?.kind).toBe("hidden");
	expect(await shownAt("2027-01-10T09:01:00Z")).toMatchObject({
		kind: "reminder",
		text: "This version is from 27 December 2026. Check for updates",
	});
	// Signed in, the app looks by itself and needs no reminder.
	waits = false;
	expect(updates.updateView().kind).toBe("hidden");
	waits = true;
	expect(requests).toEqual([]);

	release = "1.0.0";
	await updates.applyUpdate();
	expect(requests).toContain("https://downloads.tedix.dev/desktop/latest.json");
	expect(updates.lastCheck).toBe("Up to date");
	expect(updates.updateView().kind).toBe("hidden");
	release = undefined;
	setSystemTime();
});

test("update entry and menu retain valid offers and keep failed steps actionable", async () => {
	const noop = () => {};
	const asyncNoop = async () => {};
	const createUpdates = (refreshMenu: () => void) => {
		const updates = createDesktopUpdates({
			root: temp,
			localPage: {},
			quit: { source: "" },
			cloudWaits: () => false,
			refreshMenu,
			showLocalUpdate: noop,
			publish: asyncNoop,
			refresh: async () => updates.publishUpdate(),
			openSettings: noop,
			showRestarting,
			hideRestarting: noop,
			waitForPage: asyncNoop,
			pageToReopen: () => undefined,
		});
		return updates;
	};
	const updates = createUpdates(() => menu.refreshMenu());
	const menu = testMenu(updates);
	function expectEntry(kind: UpdateView["kind"], action: RegExp) {
		expect(updates.updateView().kind).toBe(kind);
		const items = menuItems[0]?.submenu as MenuItemConstructorOptions[];
		expect(
			items.find((item) => action.test(item.label ?? ""))?.click,
		).toBeFunction();
	}

	await updates.checkForUpdates(false);
	expectEntry("failed", /check.*try again/i);

	release = "2.0.0";
	const cancelled = mock(() => {});
	stalledDownload = new ReadableStream({
		start(controller) {
			controller.enqueue(new TextEncoder().encode("partial archive"));
		},
		cancel: cancelled,
	});
	const setTimer = globalThis.setTimeout;
	// Shorten the header and stream deadlines without affecting retry timers.
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(
		new Proxy(setTimer, {
			apply(target, receiver, args) {
				if (args[1] === 60_000) args[1] = 10;
				return Reflect.apply(target, receiver, args);
			},
		}),
	);
	try {
		hangBeforeHeaders = true;
		await updates.checkForUpdates(true, true);
		expect(updates.fetchFailure).toContain("did not respond");
		hangBeforeHeaders = false;
		await updates.checkForUpdates(true, true);
		expectEntry("failed", /update.*try again/i);
		expect(cancelled).toHaveBeenCalledTimes(1);
		expect(
			readdirSync(temp).some((name) => name.startsWith("tedix-update-")),
		).toBe(false);
	} finally {
		timer.mockRestore();
		stalledDownload = undefined;
	}

	await updates.checkForUpdates(true, true);
	expect(updates.checkFailure).toBeUndefined();
	release = undefined;
	await updates.checkForUpdates(true, true);
	expectEntry("ready", /restart.*2\.0\.0/i);
	expect(updates.checkFailure).toContain("503");
	let idleCheck: (() => Promise<void>) | undefined;
	const clock = spyOn(globalThis, "setTimeout").mockImplementation(
		new Proxy(setTimer, {
			apply(target, receiver, args) {
				if (args[1] === 30_000) idleCheck = args[0];
				return Reflect.apply(target, receiver, args);
			},
		}),
	);
	try {
		const clickIdle = () => {
			const items = menuItems[0]?.submenu as MenuItemConstructorOptions[];
			const action = items.find((item) => item.label?.includes("Idle"))
				?.click as () => void;
			action();
		};
		clickIdle();
		await idleCheck!();
		expect(showRestarting).not.toHaveBeenCalled();
		activeRuns = 0;
		clickIdle();
		await idleCheck!();
		expect(showRestarting).not.toHaveBeenCalled();
		clickIdle();
		await idleCheck!();
	} finally {
		clock.mockRestore();
	}
	expect(showRestarting).toHaveBeenCalledTimes(1);
	expectEntry("failed", /update.*try again/i);
	const failure = updates.failure;
	expect(failure).toMatch(/2\.0\.0.*Could not start the installer/);
	await updates.applyUpdate();
	expect(showRestarting).toHaveBeenCalledTimes(2);

	// Use a fresh controller for a new check after the failed installation.
	const next = createUpdates(noop);
	expect(next.failure).toBe(failure);
	release = "2.0.0";
	await next.checkForUpdates(false);
	expect(next.updateView().kind).toBe("failed");
	release = "1.0.0";
	await next.checkForUpdates(true, true);
	expect(readyVersion()).toBeUndefined();
	expect(next.updateView().kind).toBe("hidden");
	expect(next.recordedAppFailure).toBe(failure);

	activeRuns = 1;
	cli = { ...cli, offer: "1.1.0" };
	cliProblem = "The command-line tool check failed.";
	await next.checkForUpdates(true, true);
	expect(next.updateView().kind).toBe("ready");
	expect(next.checkFailure).toBe(cliProblem);
	await next.applyUpdate();
	expect(updateCli).toHaveBeenCalledTimes(1);
	expect(updateCli.mock.lastCall).toEqual([]);

	// While no task runs, the tool is replaced without a button or a click.
	cliProblem = undefined;
	release = "1.0.0";
	await next.checkForUpdates(false);
	expect(next.updateView().kind).toBe("ready");
	expect(updateCli).toHaveBeenCalledTimes(1);
	worksHere = false;
	updateCli.mockImplementationOnce(async (idle) => {
		expect(next.updateView().kind).toBe("hidden");
		expect(await idle?.()).toBe(true);
		worksHere = true;
		expect(await idle?.()).toBe(false);
	});
	await next.checkForUpdates(false);
	expect(updateCli).toHaveBeenCalledTimes(2);
	// A task started meanwhile, so the update waits for a click again.
	expect(next.updateView().kind).toBe("ready");
	await next.checkForUpdates(false);
	expect(updateCli).toHaveBeenCalledTimes(2);
	activeRuns = 0;
	await next.checkForUpdates(false);
	expect(updateCli).toHaveBeenCalledTimes(3);

	release = "2.0.0";
	brokenDownload = true;
	await next.checkForUpdates(true, true);
	expect(next.updateView()).toMatchObject({
		kind: "failed",
		text: "Damaged file · Try again",
	});
	expect(readyVersion()).toBeUndefined();
	release = undefined;
	await next.checkForUpdates(true, true);
	expect(next.fetchFailure).toContain("checksum");
	expect(next.checkFailure).toContain("503");

	release = "2.0.0";
	brokenDownload = false;
	cliProblem = undefined;
	await next.applyUpdate();
	expect(next.fetchFailure).toBeUndefined();
	expect(readyVersion()).toBe("2.0.0");
	expect(showRestarting).toHaveBeenCalledTimes(3);
});

test("the menu bar icon warns only while a stopped supervisor waits for Resume", async () => {
	const noop = () => {};
	const asyncNoop = async () => {};
	const restartState = { pending: false, error: "" };
	const menu = testMenu(
		createDesktopUpdates({
			root: temp,
			localPage: {},
			quit: { source: "" },
			cloudWaits: () => false,
			refreshMenu: noop,
			showLocalUpdate: noop,
			publish: asyncNoop,
			refresh: asyncNoop,
			openSettings: noop,
			showRestarting,
			hideRestarting: noop,
			waitForPage: asyncNoop,
			pageToReopen: () => undefined,
		}),
		restartState,
	);
	const quiet = { title: "", tooltip: "Tedix" };
	const warning = {
		title: "!",
		tooltip: "Tedix · This Mac isn’t receiving work",
	};
	const shownWith = (change: Partial<typeof idleRunners>) => {
		runners = { ...idleRunners, ...change };
		menu.refreshMenu();
		return { ...trayShown };
	};
	const problem = "It stopped 6 times in a row.";
	menu.createTray();
	expect(trayShown).toEqual(quiet);

	// No count changes here: the runner state alone refreshes the icon.
	expect(shownWith({ problem })).toEqual(warning);
	expect(shownWith({ running: true })).toEqual(quiet);

	const waiting = "It stopped. Tedix tries again in 5 seconds.";
	expect(shownWith({ problem: waiting, retrying: true })).toEqual(quiet);
	// The wait is over and the new process does not run yet.
	expect(shownWith({ problem: waiting })).toEqual(quiet);
	expect(shownWith({ problem })).toEqual(warning);

	expect(shownWith({ problem, paused: true })).toEqual(quiet);
	expect(shownWith({ problem })).toEqual(warning);
	expect(shownWith({ problem, starting: true })).toEqual(quiet);
	expect(shownWith({ problem })).toEqual(warning);
	restartState.pending = true;
	expect(shownWith({ problem })).toEqual(quiet);
	restartState.pending = false;
	expect(shownWith({})).toEqual(quiet);

	expect(shownWith({ problem })).toEqual(warning);
	mock.module("./platform", () => ({ ...platform, runsRunners: false }));
	expect(shownWith({ problem })).toEqual(quiet);
	mock.module("./platform", () => ({ ...platform }));
	expect(shownWith({ problem })).toEqual(warning);
	mock.module("./channel", () => ({ ...channel, isolatedDesktop: true }));
	expect(shownWith({ problem }).tooltip).toBe("Tedix");
	mock.module("./channel", () => ({ ...channel }));

	menu.loginBadge = true;
	menu.clearTrayCount();
	expect(trayShown).toEqual({ title: "!", tooltip: "Tedix needs sign-in" });

	const stopped = "This Mac isn’t receiving work";
	expect(trayStatus(false, "120", stopped)).toEqual({
		title: "99+ !",
		tooltip: `Tedix · 120 waiting for you · ${stopped}`,
		menuLabel: "120 waiting for you",
		count: "99+",
	});
	expect(trayStatus(true, "3", stopped).tooltip).toBe("Tedix needs sign-in");
	runners = idleRunners;
});
