import { afterEach, beforeEach, expect, mock, spyOn, test, vi } from "bun:test";
import { EventEmitter } from "node:events";
import type { MessageBoxOptions, WebPreferences } from "electron";
import type { UpdateClick } from "./cli";
import type { RunOptions, RunResult } from "./shell";

const orgOrigin = "https://example.os.tedix.dev";
const savedPage = `${orgOrigin}/work/items/test-job`;
const noop = () => {};
class Contents extends EventEmitter {
	crashed = false;
	destroyed = false;
	url = savedPage;
	getURL = () => this.url;
	isCrashed = () => this.crashed;
	isDestroyed = () => this.destroyed;
	loadURL = mock(async (_url: string) => {});
	loadFile = noop;
	executeJavaScript = mock(async () => undefined);
	executeJavaScriptInIsolatedWorld = mock(async () => false);
	focus = noop;
	getUserAgent = () => "test";
	setUserAgent = noop;
	setWindowOpenHandler = mock((_handler: () => { action: string }) => {});
}

class View {
	webContents = new Contents();
	setBackgroundColor = noop;
	setBounds = noop;
	setVisible = noop;

	constructor(readonly options: { webPreferences: WebPreferences }) {}
}

let window: TestWindow;
class TestWindow extends EventEmitter {
	minimized = false;
	destroyed = false;
	isVisible = () => true;
	isMinimized = () => this.minimized;
	isDestroyed = () => this.destroyed;
	getContentBounds = () => ({ width: 900, height: 600 });
	views: View[] = [];
	contentView = { addChildView: (view: View) => this.views.push(view) };
	constructor() {
		super();
		window = this;
	}
}

const prompts: {
	options: MessageBoxOptions;
	answer: (response: { response: number }) => void;
}[] = [];
const openExternal = mock(async (_url: string) => {});
const writeText = mock((_text: string) => {});
const changeRunnerLifecycle = mock(noop);
const run =
	mock<
		(command: string, args: string[], opts?: RunOptions) => Promise<RunResult>
	>();
const windowState: { quitting: boolean; restoring?: UpdateClick } = {
	quitting: false,
};
let storedSettings: { host?: string; lastOsPage?: string };
mock.module("electron", () => ({
	BrowserWindow: TestWindow,
	WebContentsView: View,
	app: {
		getVersion: () => "1.0",
		relaunch: changeRunnerLifecycle,
		quit: changeRunnerLifecycle,
	},
	clipboard: { writeText },
	Notification: class {},
	shell: { openExternal },
	dialog: {
		showMessageBox: (_window: TestWindow, options: MessageBoxOptions) => {
			const result = Promise.withResolvers<{ response: number }>();
			options.signal?.addEventListener(
				"abort",
				() => {
					result.resolve({ response: options.cancelId! });
				},
				{ once: true },
			);
			prompts.push({ options, answer: result.resolve });
			return result.promise;
		},
	},
}));
mock.module("./desktop-window-state", () => ({
	windowState,
	osOrigin: () => `https://${storedSettings.host ?? "os.tedix.dev"}`,
}));
mock.module("./window-bounds", () => ({
	savedBounds: () => undefined,
	defaultBounds: () => ({}),
	saveBounds: noop,
}));
mock.module("./setup-login-recovery", () => ({
	loginRecoveryState: () => ({}),
}));
mock.module("./setup-runtime", () => ({
	settings: () => storedSettings,
	saveSettings: (change: typeof storedSettings) => {
		storedSettings = { ...storedSettings, ...change };
	},
}));
mock.module("./setup-state", () => ({
	setupState: () => ({ report: "test diagnostics" }),
}));
mock.module("./update", () => ({ readyVersion: () => "2.0" }));
mock.module("./log", () => ({ log: noop }));
mock.module("./runners", () => ({
	startRunners: changeRunnerLifecycle,
	stopRunners: changeRunnerLifecycle,
	restartRunners: changeRunnerLifecycle,
}));
mock.module("./cli", () => ({ restartSupervisor: changeRunnerLifecycle }));
const shell = await import("./shell");
mock.module("./shell", () => ({ ...shell, run }));

const { createMainWindow } = await import("./desktop-main-window");
const { runFolderTasks } = await import("./local-tasks");
const applyUpdate = mock(async () => {});
const findSidebar = mock(async () => {});
const asyncNoop = async () => {};

beforeEach(() => {
	vi.useFakeTimers({ now: 1 });
	prompts.length = 0;
	windowState.quitting = false;
	windowState.restoring = undefined;
	storedSettings = {};
	for (const spy of [
		openExternal,
		writeText,
		applyUpdate,
		changeRunnerLifecycle,
		findSidebar,
	]) {
		spy.mockClear();
	}
	run.mockReset();
});

afterEach(() => {
	window?.emit("closed");
	vi.clearAllTimers();
	vi.useRealTimers();
});

function openWindow(localPage: WebPreferences = {}, cloudWaits = true) {
	createMainWindow({
		root: import.meta.dir,
		localPage,
		cloudWaits: () => cloudWaits,
		updateDock: noop,
		clearTrayCount: noop,
		readAppSignIn: asyncNoop,
		taskPageOpened: noop,
		openSetupChecklist: noop,
		navigation: { configureWindowOpen: noop, configureOsNavigation: noop },
		restartOverlay: {
			showRestarting: asyncNoop,
			hideRestarting: noop,
			view: undefined,
			pageBack: Promise.resolve(),
		},
		updates: {
			checkOnFocus: noop,
			applyUpdate,
			setUpdateButton: noop,
			updateView: () => ({
				kind: "ready",
				text: "Ready",
				label: "Ready",
				place: "corner",
				dark: false,
			}),
			noteEntry: noop,
			overlay: {
				sidebarSpot: null,
				sidebarMoving: false,
				presenting: false,
				width: 0,
				height: 0,
			},
			findSidebar,
			watchSidebar: asyncNoop,
			restoreSidebarRoom: noop,
			setPageDark: noop,
			publishUpdate: noop,
		},
	});
	const [os, ...otherViews] = window.views;
	const contents = os!.webContents;
	if (cloudWaits)
		contents.emit("did-navigate-in-page", {}, savedPage + "?filter=test", true);
	return { contents, otherViews };
}

async function choose(label: string) {
	const prompt = prompts.at(-1)!;
	expect(prompt.options.buttons).toContain(label);
	prompt.answer({ response: prompt.options.buttons!.indexOf(label) });
	await Promise.resolve();
}

test("a normal launch reopens the last chat, workspace file or Home", () => {
	const chat = `${orgOrigin}/chat?conversation=ws%3A00000000-0000-4000-8000-000000000001%3Asoup`;
	const file = `${orgOrigin}/workspace/00000000-0000-4000-8000-000000000002?workpiece=output%3A00000000-0000-4000-8000-000000000003`;
	const { contents } = openWindow({}, false);
	expect(contents.loadURL.mock.calls).toEqual([["https://os.tedix.dev/chat"]]);
	contents.emit("did-navigate", {}, `${orgOrigin}/chat`, 200);
	contents.emit(
		"did-navigate-in-page",
		{},
		`${chat}&intent=discard#discard`,
		true,
	);

	function reopen(page: string): Contents {
		windowState.quitting = true;
		window.emit("closed");
		windowState.quitting = false;
		const launch = openWindow({}, false).contents;
		expect(launch.loadURL.mock.calls).toEqual([[page]]);
		return launch;
	}

	const chatWindow = reopen(chat);
	chatWindow.emit("did-navigate", {}, file, 200);
	chatWindow.emit(
		"did-navigate",
		{},
		`${orgOrigin}/oauth/desktop#authorize=secret`,
		200,
	);
	chatWindow.emit("did-navigate-in-page", {}, `${orgOrigin}/`, false);
	chatWindow.emit("did-navigate", {}, `${orgOrigin}/`, 500);
	const fileWindow = reopen(file);
	fileWindow.emit("did-navigate-in-page", {}, `${orgOrigin}/`, true);
	reopen(`${orgOrigin}/`);

	storedSettings.host = "other.os.tedix.dev";
	reopen("https://other.os.tedix.dev/chat");
	windowState.restoring = { page: chat, dark: true };
	reopen(chat);
});

test("only local overlays receive the preload and both block navigation and popups", () => {
	const preload = "/app/out/preload.cjs";
	const { otherViews } = openWindow({ preload });
	expect(window.views[0]!.options.webPreferences.preload).toBeUndefined();
	expect(otherViews).toHaveLength(2);
	for (const view of otherViews) {
		expect(view.options.webPreferences.preload).toBe(preload);
		const preventDefault = mock(noop);
		view.webContents.emit("will-navigate", { preventDefault });
		expect(preventDefault).toHaveBeenCalled();
		const openPopup = view.webContents.setWindowOpenHandler.mock.calls[0]?.[0];
		expect(openPopup?.()).toEqual({ action: "deny" });
	}
});

test("an OS page that loads but never mounts can be reopened at the same workspace app", async () => {
	const { contents } = openWindow();
	const page = `${orgOrigin}/workspace/test?workpiece=gadget%3Atest`;
	contents.url = `${page}&intent=discard#discard`;
	contents.emit("did-navigate", {}, contents.url, 200);
	contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(true);
	contents.emit("did-finish-load");
	await vi.advanceTimersByTimeAsync(19_999);
	expect(prompts).toHaveLength(0);
	await vi.advanceTimersByTimeAsync(1);
	expect(prompts[0]?.options.detail).toContain("loaded but didn’t start");
	expect(contents.loadURL).not.toHaveBeenCalled();
	await choose("Retry");
	expect(contents.loadURL.mock.calls).toEqual([[page]]);
});

test("replacing the OS document discards a late startup check from the previous load", async () => {
	const { contents } = openWindow();
	const oldCheck = Promise.withResolvers<boolean>();
	contents.executeJavaScriptInIsolatedWorld.mockReturnValueOnce(
		oldCheck.promise,
	);
	contents.emit("did-finish-load");
	await vi.advanceTimersByTimeAsync(20_000);
	contents.emit("did-start-navigation", {
		isMainFrame: true,
		isSameDocument: false,
	});
	contents.emit("did-navigate", {}, contents.url, 200);
	contents.emit("did-finish-load");
	oldCheck.resolve(true);
	await vi.advanceTimersByTimeAsync(20_000);
	expect(contents.executeJavaScriptInIsolatedWorld).toHaveBeenCalledTimes(2);
	expect(prompts).toHaveLength(0);
});

test("a persistent OS hang offers one Retry, then stops at the browser and diagnostics choices", async () => {
	const { contents, otherViews } = openWindow();
	const otherPage = "https://example.os.tedix.dev/chat";
	contents.emit("did-navigate-in-page", {}, otherPage, false);
	contents.emit("did-fail-load", {}, -2, "failed", otherPage, false);
	expect(prompts).toHaveLength(0);

	window.minimized = true;
	contents.emit("unresponsive");
	vi.advanceTimersByTime(10_000);
	expect(prompts).toHaveLength(0);
	window.minimized = false;
	window.emit("restore");
	expect(contents.loadURL).not.toHaveBeenCalled();
	const load = Promise.withResolvers<void>();
	contents.loadURL.mockReturnValueOnce(load.promise);
	await choose("Retry");

	contents.emit("did-fail-load", {}, -2, "failed", savedPage, true);
	expect(prompts).toHaveLength(1);
	vi.advanceTimersByTime(10_000);
	const fallbackChoices = prompts[1]!.options.buttons;
	expect(fallbackChoices).not.toContain("Retry");
	expect(fallbackChoices).not.toContain("Install 2.0");
	vi.advanceTimersByTime(60_000);
	await choose("Copy diagnostics");
	expect(writeText.mock.calls).toEqual([["test diagnostics"]]);
	expect(prompts[2]!.options.buttons).not.toContain("Retry");
	await choose("Open in browser");
	expect(openExternal.mock.calls).toEqual([[savedPage]]);
	window.emit("show");
	await choose("Cancel");
	window.emit("restore");
	contents.emit("unresponsive");
	vi.advanceTimersByTime(60_000);
	expect(prompts).toHaveLength(4);
	expect(contents.loadURL.mock.calls).toEqual([[savedPage]]);
	for (const view of otherViews)
		expect(view.webContents.loadURL).not.toHaveBeenCalled();
	load.reject(new Error("load interrupted"));
});

test("a transient OS hang cancels its timer and a late Retry answer is ignored", async () => {
	const { contents, otherViews } = openWindow();
	window.emit("show");
	for (const view of otherViews) view.webContents.emit("unresponsive");
	vi.advanceTimersByTime(10_000);
	expect(prompts).toHaveLength(0);

	contents.emit("unresponsive");
	findSidebar.mockClear();
	vi.advanceTimersByTime(9_999);
	expect(findSidebar).not.toHaveBeenCalled();
	contents.emit("responsive");
	vi.advanceTimersByTime(10_001);
	expect(findSidebar).toHaveBeenCalled();
	expect(prompts).toHaveLength(0);

	contents.emit("unresponsive");
	vi.advanceTimersByTime(10_000);
	const dialog = prompts[0]!;
	dialog.answer({ response: 0 });
	contents.emit("responsive");
	await Promise.resolve();
	expect(dialog.options.signal?.aborted).toBe(true);
	expect(contents.loadURL).not.toHaveBeenCalled();
});

test("renderer exit cancels hang recovery and keeps crash retries at 500, 1000 and 2000 ms", async () => {
	const { contents } = openWindow();
	contents.emit("unresponsive");
	vi.advanceTimersByTime(10_000);
	const dialog = prompts[0]!;
	dialog.answer({ response: 0 });
	contents.crashed = true;
	contents.emit("render-process-gone", {}, { reason: "crashed" });
	contents.emit("render-process-gone", {}, { reason: "crashed" });
	await Promise.resolve();
	expect(dialog.options.signal?.aborted).toBe(true);

	for (const [index, delay] of [500, 1_000, 2_000].entries()) {
		vi.advanceTimersByTime(delay - 1);
		expect(contents.loadURL).toHaveBeenCalledTimes(index);
		vi.advanceTimersByTime(1);
		expect(contents.loadURL.mock.calls[index]).toEqual([savedPage]);
		contents.emit("render-process-gone", {}, { reason: "crashed" });
	}
	vi.advanceTimersByTime(20_000);
	expect(contents.loadURL).toHaveBeenCalledTimes(3);
	expect(prompts).toHaveLength(2);
	expect(prompts[1]!.options.buttons).toContain("Install 2.0");
	await choose("Cancel");
});

test.each(["close", "destroy", "clean exit", "quit"])(
	"%s stops pending hang recovery",
	(action) => {
		const { contents } = openWindow();
		contents.emit("unresponsive");
		switch (action) {
			case "close":
				window.destroyed = true;
				window.emit("closed");
				break;
			case "destroy":
				contents.destroyed = true;
				contents.emit("destroyed");
				break;
			case "clean exit":
				contents.emit("render-process-gone", {}, { reason: "clean-exit" });
				break;
			case "quit":
				windowState.quitting = true;
				break;
		}
		vi.advanceTimersByTime(20_000);
		expect(prompts).toHaveLength(0);
		expect(contents.loadURL).not.toHaveBeenCalled();
	},
);

test("the same folder job and Attempt heartbeat and finish once after OS view recovery", async () => {
	const { contents } = openWindow();
	const job = { id: "test-job", attemptId: "test-attempt" };
	const calls: { path: string; input: unknown }[] = [];
	const execution = Promise.withResolvers<AbortSignal | undefined>();
	const result = Promise.withResolvers<RunResult>();
	const heartbeat = Promise.withResolvers<unknown>();
	const settlement = Promise.withResolvers<unknown>();
	run.mockImplementation(async (_command, _args, options) => {
		execution.resolve(options?.signal);
		return result.promise;
	});
	const respond = async (
		url: Parameters<typeof fetch>[0],
		init?: RequestInit,
	) => {
		const path = String(url).replace("http://localhost:8790/rpc/", "");
		const input: unknown = JSON.parse(String(init?.body)).json;
		calls.push({ path, input });
		switch (path) {
			case "workItems/list":
				return Response.json({
					json: {
						data: [
							{
								id: job.id,
								title: "Test",
								projectId: "p",
								executorType: "external_agent",
								executorId: "claude-code",
								dispatchState: "ready",
							},
						],
					},
				});
			case "externalAgentIdentity/openOwnerHostSession":
				return Response.json({ json: { session: { id: "test-session" } } });
			case "workItems/startAttempt":
				return Response.json({ json: { attempt: { id: job.attemptId } } });
			case "workItems/heartbeatAttempt":
				heartbeat.resolve(input);
				return Response.json({ json: {} });
			case "workItems/settleAttempt":
				settlement.resolve(input);
				return Response.json({ json: {} });
			default:
				throw new Error("Unexpected request " + path);
		}
	};
	const fetchMock = spyOn(globalThis, "fetch").mockImplementation(
		Object.assign(respond, { preconnect: fetch.preconnect }),
	);
	const controller = new AbortController();
	try {
		runFolderTasks(
			import.meta.dir,
			{ workspaceId: "w", projectId: "p", appId: "a" },
			() => [{ executor: "claude-code", label: "Test", command: "test-agent" }],
			controller.signal,
		);
		const executionSignal = await execution.promise;
		contents.emit("unresponsive");
		vi.advanceTimersByTime(10_000);
		await choose("Retry");
		contents.emit("responsive");
		expect(contents.loadURL).toHaveBeenCalledTimes(1);
		vi.advanceTimersByTime(50_000);
		expect(await heartbeat.promise).toEqual(job);
		expect(prompts).toHaveLength(1);
		expect(executionSignal?.aborted).toBe(false);
		result.resolve({
			ok: true,
			output: JSON.stringify({ result: "Finished once" }),
		});
		expect(await settlement.promise).toEqual({
			...job,
			outcome: "succeeded",
			summary: "Finished once",
		});
		expect(
			calls.filter(({ path }) => path === "workItems/startAttempt"),
		).toMatchObject([
			{ path: "workItems/startAttempt", input: { id: job.id } },
		]);
		expect(
			calls.filter(({ path }) => path === "workItems/settleAttempt"),
		).toHaveLength(1);
		expect(run).toHaveBeenCalledTimes(1);
		expect(changeRunnerLifecycle).not.toHaveBeenCalled();
		expect(applyUpdate).not.toHaveBeenCalled();
	} finally {
		controller.abort();
		result.resolve({ ok: true, output: "Test ended" });
		fetchMock.mockRestore();
	}
});
