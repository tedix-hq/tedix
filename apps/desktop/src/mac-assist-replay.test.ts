import { expect, mock, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Window } from "happy-dom";
import { decode, encode } from "jpeg-js";
import { connectionLost } from "./mac-assist-result";
import { controlMacKeys } from "./channel";
import type { MacJob } from "./mac-agent";
import type { NumberedStops, StopOutcome } from "./mac-handoff";
import type { SpeechEvent } from "./mac-listener";
import { watchQuestion } from "./mac-watch";
import { OsStreamInterrupted } from "./os-call";
import type { ScreenContext } from "@tedix/api-contract/utils/mac-control";

// Replay the real controller over fake transport, as in ThinkFlowLab/openSkydive
// qa/replay/duplex_controller.mjs (Apache-2.0, 96055b6). Recheck the target before
// dispatch, as in owainlewis/skyfall Controller.swift:104-111 (MIT, d934fa9).
const root = fileURLToPath(new URL("..", import.meta.url));
const bounds = { x: 0, y: 0, width: 1024, height: 768 };
const display = { id: 1, bounds, workArea: bounds };
/** A second display, which only the drawing case has. */
const side = { x: -200, y: -50, width: 1024, height: 768 };
const otherDisplay = { x: -1440, y: -200, width: 1440, height: 900 };
let displays: (typeof display)[] = [display];
const noop = () => {};
const handlers = new Map<string, (event: object, value: unknown) => unknown>();
const mainEvents = new EventEmitter();
const rendererEvents = new EventEmitter();
const appEvents = new EventEmitter();
const powerEvents = new EventEmitter();
let panel: FakeWindow;
let shortcutAvailable = false;
const shortcuts = new Map<string, () => void>();
let coveredClick = false;

function toolbarCovers(x: number, y: number) {
	const bar = panel.getBounds();
	const px = (x * bounds.width) / 1000;
	const py = (y * bounds.height) / 1000;
	return (
		px >= bar.x &&
		px < bar.x + bar.width &&
		py >= bar.y &&
		py < bar.y + bar.height
	);
}

class FakeWindow extends EventEmitter {
	static getFocusedWindow = () => null;
	static made: FakeWindow[] = [];
	takesMouse = true;
	private url = "";
	private destroyed = false;
	private focused = false;
	webContents = Object.assign(new EventEmitter(), {
		ipc: new EventEmitter(),
		mainFrame: {},
		getURL: () => this.url,
		// Only the drawing overlay runs a script in its page.
		executeJavaScript: async (script: string) => {
			if (!overlays.includes(this)) overlays.push(this);
			this.painted.push(
				[...script.matchAll(/data-id=\\"([^\\]+)/g)].map((found) => found[1]!),
			);
			this.markup = script;
		},
		isDestroyed: () => this.destroyed,
		setWindowOpenHandler: noop,
		focus: mock(noop),
		send: (channel: string, ...args: unknown[]) =>
			rendererEvents.emit(channel, {}, ...args),
	});

	/** The ids on the panel, each time it was painted. */
	painted: string[][] = [];
	markup = "";
	constructor(private area: typeof bounds) {
		super();
		FakeWindow.made.push(this);
	}

	setVisibleOnAllWorkspaces = noop;
	setAlwaysOnTop = noop;
	show = mock(noop);
	showInactive = mock(noop);
	setContentProtection = mock(noop);
	isDestroyed = () => this.destroyed;
	focus = () => {
		this.focused = true;
	};
	blur = () => {
		this.focused = false;
	};
	isFocused = () => this.focused;
	setFocusable = noop;
	setIgnoreMouseEvents = (ignore: boolean) => {
		this.takesMouse = !ignore;
	};
	getBounds = () => this.area;
	setBounds = (area: typeof bounds) => (this.area = area);
	setPosition = (x: number, y: number) => {
		this.area = { ...this.area, x, y };
	};
	async loadFile(file: string, options?: { query?: Record<string, string> }) {
		const url = pathToFileURL(file);
		url.search = new URLSearchParams(options?.query).toString();
		this.url = url.href;
		this.loads++;
		panel = this;
	}
	loads = 0;
	async loadURL(url: string) {
		this.url = url;
		this.loads++;
	}
	destroy() {
		this.destroyed = true;
		this.emit("closed");
	}
}

const overlays: FakeWindow[] = [];
const ipc = mock(async (channel: string, value?: unknown) => {
	const handler = handlers.get(channel);
	if (!handler) throw Error(`Missing IPC handler: ${channel}`);
	const page = panel.loads;
	const answer = await handler(
		{ sender: panel.webContents, senderFrame: panel.webContents.mainFrame },
		value,
	);
	// A reload ends the page that asked: Electron never answers it.
	if (channel === "mac-assist:handoff" && panel.loads !== page)
		await new Promise(() => {});
	return answer;
});
let profile: string;
/** What the Mac's clipboard holds. */
let fixtureClipboard = "";
mock.module("electron", () => ({
	clipboard: { readText: async () => fixtureClipboard },
	nativeImage: {
		createFromDataURL: (url: string) => {
			const image = decode(Buffer.from(url.split(",")[1]!, "base64"), {
				useTArray: true,
			});
			return { toBitmap: () => image.data, getSize: () => image };
		},
	},
	app: Object.assign(appEvents, {
		getPath: () => profile,
		getPreferredSystemLanguages: () => ["en-US"],
	}),
	BrowserWindow: FakeWindow,
	shell: { openExternal: async () => {} },
	desktopCapturer: {
		getSources: async () => [
			{ id: "screen:1:0", display_id: "1" },
			{ id: "screen:2:0", display_id: "2" },
			{ id: "window:31:0", name: "Fixture B" },
		],
	},
	globalShortcut: {
		register: (key: string, callback: () => void) => {
			if (shortcutAvailable) shortcuts.set(key, callback);
			return shortcutAvailable;
		},
		unregister: (key: string) => shortcuts.delete(key),
	},
	powerMonitor: Object.assign(powerEvents, {
		getSystemIdleState: () => "active",
	}),
	ipcMain: Object.assign(mainEvents, {
		handle: (name: string, fn: (event: object, value: unknown) => unknown) =>
			handlers.set(name, fn),
		removeHandler: (name: string) => handlers.delete(name),
	}),
	ipcRenderer: Object.assign(rendererEvents, {
		invoke: ipc,
		send: (name: string) =>
			mainEvents.emit(name, { sender: panel.webContents }),
	}),
	contextBridge: {
		exposeInMainWorld: (name: string, value: unknown) =>
			Object.defineProperty(globalThis, name, { configurable: true, value }),
	},
	screen: Object.assign(new EventEmitter(), {
		getPrimaryDisplay: () => display,
		getCursorScreenPoint: () => ({ x: 20, y: 20 }),
		getAllDisplays: () => displays,
		getDisplayMatching: (rect: typeof bounds) => {
			const overlap = ({ bounds }: typeof display) =>
				Math.max(
					0,
					Math.min(rect.x + rect.width, bounds.x + bounds.width) -
						Math.max(rect.x, bounds.x),
				) *
				Math.max(
					0,
					Math.min(rect.y + rect.height, bounds.y + bounds.height) -
						Math.max(rect.y, bounds.y),
				);
			return displays.reduce((best, next) =>
				overlap(next) > overlap(best) ? next : best,
			);
		},
	}),
	systemPreferences: {
		isTrustedAccessibilityClient: () => true,
		getMediaAccessStatus: () => screenAccess,
	},
	session: {
		fromPartition: () => ({
			setPermissionCheckHandler: noop,
			setPermissionRequestHandler: noop,
			setDisplayMediaRequestHandler: noop,
		}),
	},
}));
/** Sends Desktop a request as a program on this Mac does over its socket. */
let requestFromAgent: (job: MacJob) => unknown = noop;
mock.module("./mac-agent", () => ({
	listenForMacTasks: (run: (job: MacJob) => unknown) => {
		requestFromAgent = run;
	},
}));

let screenAccess = "granted";
let sharedWindowRect = "0,0,800,600";
test("a new tour restores the permissions page after System Settings quits the app", async () => {
	profile = await mkdtemp(join(tmpdir(), "mac-tour-reopen-"));
	const { macTour } = await import("./mac-tour");
	const act = (action: string) =>
		panel.webContents.ipc.emit(
			"tour",
			{ senderFrame: panel.webContents.mainFrame },
			action,
		);
	try {
		const fresh = macTour(root);
		expect(fresh.pending()).toBe(false);
		fresh.show(noop, true);
		act("screen");
		panel.destroy();

		const reopened = macTour(root);
		expect(reopened.pending()).toBe(true);
		reopened.show(noop, true);
		expect(new URL(panel.webContents.getURL()).searchParams.get("page")).toBe(
			"permissions",
		);
		act("finish");
		const finished = macTour(root);
		expect(finished.pending()).toBe(false);
		expect(finished.first()).toBe(false);

		// A task that waited for Screen Recording comes back after the tour.
		const returned: (string | undefined)[] = [];
		finished.show((task) => returned.push(task), true, "Rename the note");
		expect(new URL(panel.webContents.getURL()).searchParams.get("page")).toBe(
			"permissions",
		);
		act("screen");
		panel.destroy();
		macTour(root).show((task) => returned.push(task), true);
		act("finish");
		expect(returned).toEqual(["Rename the note"]);
	} finally {
		await rm(profile, { recursive: true, force: true });
	}
});
const log = mock((_message: string) => {});
/** What the program that asked was told. */
const agentFinished = mock((_message: string) => {});
mock.module("./log", () => ({ log }));
mock.module("./mac-installed-apps", () => ({
	installedMacApps: async () => ({
		names: ["Safari", "TextEdit", "Sketch Pad"],
		resolve: async (name: string) => {
			if (name === "Sketch Pad")
				return {
					name,
					bundle: "example.sketch",
					path: "/Applications/Sketch Pad.app",
				};
			if (name === "TextEdit" || name === "Safari")
				return {
					name,
					bundle: "com.apple." + name,
					path:
						(name === "Safari" ? "/Applications/" : "/System/Applications/") +
						name +
						".app",
				};
		},
	}),
}));
/** Set while a replay plans with Tedix Cloud, which can note text. */
let cloudPlan: ((context: ScreenContext) => Promise<unknown>) | undefined;
const { macCloud, ...cloudModule } = await import("./mac-cloud");
const replayAccount = {
	session: {
		fetch: async () => Response.json({ json: { ready: true } }),
	} as unknown as Electron.Session,
	page: "https://alpha.os.tedix.dev/chat",
	email: "member@example.test",
};
mock.module("./mac-cloud", () => ({
	...cloudModule,
	macCloud: (...args: Parameters<typeof macCloud>) =>
		cloudPlan
			? {
					// Only the planning is replayed; the rest is the real client.
					...macCloud(() => replayAccount)!,
					plan: cloudPlan,
				}
			: macCloud(...args),
}));
/** Set while a replay counts the jobs an agent would get, without posting. */
let agentJobs: string[] | undefined;
let jobHolds: ReturnType<typeof Promise.withResolvers<void>>[] | undefined;
/** Which pair of quick words a typed session replays. */
let typedPair:
	| "ordered"
	| "reversed"
	| "refused"
	| "card"
	| "watched"
	| "stop"
	| "replaced"
	| "replacedThenStop" = "ordered";
/** What a counted job request is answered with. */
let agentAnswer = "Codex has the job.";
/** A stop whose answer the replay holds back. */
let agentStop: Promise<{ text: string; stops?: StopOutcome }> | undefined;
/** A refused stop's answer, for one job. */
const refusedStop = (text: string) => ({
	text,
	stops: { failed: [{ job: "delete", text }], stopped: [] },
});
let jobsSeen: { caption: string; told: string } | undefined;
const { inGerman, joinAnswers } = await import("./mac-german");
/**
 * Set while a replay hands jobs to a simulated Tedix, so that their state is
 * kept by the real handoff. A stop waits here until the replay lets it through.
 */
let jobServer: ReturnType<typeof simulatedJobs> | undefined;
function simulatedJobs(pollMs = 20) {
	const runs = new Map<
		string,
		{ id: string; runtimeState: string; outcome?: string }
	>();
	const server = {
		handoff: undefined as ReturnType<typeof macHandoff> | undefined,
		created: [] as string[],
		calls: [] as string[],
		/** Jobs whose stop reached Tedix. */
		asked: [] as string[],
		/** Jobs whose run Tedix took a stop for. */
		stopped: [] as string[],
		finish(id: string, outcome: "succeeded" | "cancelled") {
			runs.set(id, { id: `${id}-run`, runtimeState: "finished", outcome });
		},
		held: new Map<string, ReturnType<typeof Promise.withResolvers<boolean>>>(),
		hold(title: string) {
			const held = Promise.withResolvers<boolean>();
			server.held.set(title, held);
			return (refused: boolean) => held.resolve(refused);
		},
		place: (request: { who: string; job: string }) => ({
			where: "project Fixture",
			agent: { label: request.who, reference: {} as never },
			filing: { projectId: "fixture" },
			job: request.job,
			show: noop,
			pollMs,
			call: async <T>(path: string, input: object) => {
				server.calls.push(path);
				const { title, id = title! } = input as {
					title?: string;
					id?: string;
				};
				if (path === "workItems/create") server.created.push(id);
				// A second job of the same words is another job.
				if (path === "workItems/create" && runs.has(id))
					return { id: `${id} (2)`, version: 1 } as T;
				if (path === "workItems/listAttempts")
					return {
						data: [{ outcome: null, summary: null, ...runs.get(id)! }],
					} as T;
				if (path === "workItems/getById")
					return {
						workItem: { disposition: "accepted" },
						readiness: {},
					} as T;
				if (path === "workItems/accept")
					runs.set(id, { id: `${id}-run`, runtimeState: "running" });
				if (path === "workItems/stopAttempt") {
					server.asked.push(id);
					if (await server.held.get(id)?.promise)
						throw new OsCallError("FORBIDDEN", "No.");
					server.stopped.push(id);
				}
				return { id, version: 1 } as T;
			},
		}),
	};
	return server;
}
/** Set while a replay says a job was handed over from here. */
let handedJobs: number | undefined;
const { answerHandoff, macHandoff, ...handoffModule } =
	await import("./mac-handoff");
const { OsCallError } = await import("./os-call");
mock.module("./mac-handoff", () => ({
	...handoffModule,
	macHandoff: (...args: Parameters<typeof macHandoff>) => {
		if (jobServer) args[0] = jobServer.place;
		const handoff = macHandoff(...args);
		if (jobServer) jobServer.handoff = handoff;
		return {
			...handoff,
			jobs: () =>
				handedJobs === undefined
					? handoff.jobs()
					: Array.from({ length: handedJobs }, () => ({
							id: "fixture",
							who: "Codex",
							title: "fixture",
							where: "Fixture",
							state: "running" as const,
						})),
		};
	},
	answerHandoff: async (...args: Parameters<typeof answerHandoff>) => {
		if (!agentJobs) return answerHandoff(...args);
		agentJobs.push(args[1].do);
		if (jobHolds) {
			// A slow lookup: answered when the replay lets it.
			const held = Promise.withResolvers<void>();
			jobHolds.push(held);
			await held.promise;
		}
		if (args[1].do === "stop" && agentStop) return agentStop;
		return { text: agentAnswer };
	},
}));
let noLocalModel = false;
mock.module("./local-model-scan", () => ({
	discoverLocalModels: async () =>
		noLocalModel
			? []
			: [
					{
						provider: "compatible",
						port: 8080,
						label: "Replay",
						ids: ["fixture"],
					},
				],
}));

let activation:
	| "panel"
	| "obscured"
	| "ambiguous"
	| "stopActivation"
	| undefined;
let heldActivation: { signal: AbortSignal; finish: () => void } | undefined;
/** How long the next look at the front window for a plan takes. */
/** What Control Mac says when it holds a job start it cannot judge. */
const heldText =
	"Nothing was handed over. Your last request got no answer, so it may have asked to be shown. Say “never mind” or press Stop, then ask again.";
let slowCapture = 0;
function readActivation() {
	if (!heldActivation) throw Error("No activation pending");
	return heldActivation;
}
let frontWindow = 30;
let frontPid = 42;
let frontBundle = "test.fixture";
let fixtureFocus = "field-a";
let protectedControl = false;
/** The name the Mac reports for the control. Empty: an unnamed one. */
let controlName = "";
/** The helper once finds another control than the one that was reviewed. */
let replaceOnFirstReturn = false;
let screenAlert: Promise<string> | undefined;
let inspectionFailure:
	| "lateScreenAlert"
	| "screenRecordingRefused"
	| "changedTarget"
	| undefined;
let frontMonitor: PassThrough;
const restored: number[] = [];
const keyboardHandoffs: string[][] = [];
let refuseFirstPasteStep = false;
let returnsToFirstApp = false;
function activateFixture(pid: number) {
	frontPid = pid;
	frontMonitor.write(`${pid}\n`);
}

// Two-window mode: each picture belongs to the app in front, an app switch
// goes through, is confirmed late or is refused, and the window in front
// covers part of the other one.
const windows = {
	Safari: { pid: 42, window: 30, left: 0, right: 700 },
	TextEdit: { pid: 43, window: 32, left: 300, right: 1000 },
};
type App = keyof typeof windows;
type Turn = {
	/** Whose picture this step has to be planned on. */
	app: App;
	action: "press" | "open_app" | "type" | "click" | "wait" | "done" | "blocked";
	text?: string;
	x?: number;
	/** False when the planner says it wrote the text itself. */
	copied?: boolean;
	then?: object[];
};
type TwoWindows = {
	task: string;
	plan: Turn[];
	source?: App;
	/** What each switch does, in order. */
	switches: ("ok" | "late" | "refused")[];
	/** Saving opens a sheet that asks where to. */
	sheet?: boolean;
	/** A step changes what the window shows, as opening an item does. */
	navigates?: boolean;
	/** How many steps are shown to the person, who goes on with Next step. */
	shows?: number;
	/** What the Mac says about typed text. */
	receipt?: string;
	/** The field is another one when the typed text reaches it. */
	moved?: boolean;
	/** The person takes the pointer while text is typed, then does this. */
	afterPause?: "continue" | "command";
	/**
	 * The person takes the pointer or keys while this planner request is
	 * answered, then goes on. `change` is what else happened meanwhile.
	 */
	takeover?: {
		at: number;
		input: "input\n" | "move\n";
		change?: "screen" | "focus";
	};
	/** Collects every planner request. */
	bodies?: string[];
	/** With approval cards, each allowed as it comes. */
	cards?: boolean;
	/** What each Command-C copies, or undefined if it leaves the clipboard alone. */
	copies?: (string | undefined)[];
};
let two: TwoWindows | undefined;
/** The page scripts are loaded anew for each run. */
let twoRuns = 0;
const frontApp = (): App =>
	frontBundle === "com.apple.TextEdit" ? "TextEdit" : "Safari";
const noteApp = (): App => (two?.source === "TextEdit" ? "Safari" : "TextEdit");
function showApp(app: App) {
	frontWindow = windows[app].window;
	frontBundle = `com.apple.${app}`;
	activateFixture(windows[app].pid);
}
/** False when the app stays behind, as macOS may leave it. */
function switchTo(app: App) {
	const outcome = two!.switches.shift() ?? "ok";
	if (outcome === "ok") showApp(app);
	// After the helper has answered, within the time the task still looks.
	if (outcome === "late") void Bun.sleep(300).then(() => showApp(app));
	return outcome !== "refused";
}
const windowAt = (x: number) => {
	const front = windows[frontApp()];
	const behind = windows[frontApp() === "Safari" ? "TextEdit" : "Safari"];
	return x >= front.left && x < front.right ? front.window : behind.window;
};
let recognizer: PassThrough;
let inputMonitor: PassThrough;
let noteInput: ((action: string, text: string) => string | Error) | undefined;
/** What the Mac reads in the windows on screen. */
let windowTexts: string[] = [];
/** The scope of each read of source windows. */
const textReads: string[][] = [];
/** Set while the real target check answers for one made-up focused button. */
let madeUp:
	| {
			binary: string;
			keys: string;
			control: string[];
			cards: string[];
			/** Steps refused at delivery because the button changed. */
			changed: number;
			/** Runs while the card for the key waits. */
			waiting?: () => void;
	  }
	| undefined;
/** Marks every inspected control as private, as the native helper can. */
let privateField = false;
/** What the Mac reports as focused for a press of Space. */
let focused: { role: string; label: string } | undefined;
const inputs: {
	action: string;
	x: number;
	window?: number;
	at: number;
	text: string;
}[] = [];
mock.module("node:child_process", () => ({
	spawn(file: string, [mode]: string[]) {
		const child = Object.assign(new EventEmitter(), {
			stdout: new PassThrough(),
			stdin: new PassThrough(),
			kill: () => child.emit("close", 0),
		});
		if (basename(file) === process.arch && file.includes("/mac-speech/")) {
			if (mode === "listen") recognizer = child.stdout;
			else if (mode === "check")
				queueMicrotask(() => {
					child.stdout.end('{"languages":{"en-US":"ready"}}\n');
					child.emit("close", 0);
				});
			else throw Error(`Unexpected speech helper mode: ${mode}`);
		} else if (file.includes("/mac-control/") && mode === "monitor") {
			inputMonitor = child.stdout;
			queueMicrotask(() => child.stdout.write("ready\n"));
		} else if (file.includes("/mac-control/") && mode === "front-monitor") {
			frontMonitor = child.stdout;
			frontMonitor.write(`${frontPid}\n`);
		} else throw Error(`Unexpected helper spawn: ${file} ${mode}`);
		return child;
	},
	execFile(
		file: string,
		[mode, ...args]: string[],
		{ signal }: { signal: AbortSignal },
		reply: (error: Error | null, result: string) => void,
	) {
		if (file === "/usr/bin/open") {
			// An approved switch in a card build names the app.
			if (mode === "-a" && two) {
				signal.throwIfAborted();
				inputs.push({
					action: "open_app",
					x: 0,
					text: args[0]!,
					at: performance.now(),
				});
				switchTo(args[0] as App);
				reply(null, "");
				return { stdin: { on: noop, end: noop } };
			}
			const app =
				mode === "/Applications/Sketch Pad.app"
					? "Sketch Pad"
					: mode === "/System/Applications/TextEdit.app"
						? "TextEdit"
						: "Safari";
			expect(mode).toBe(
				app === "Sketch Pad"
					? "/Applications/Sketch Pad.app"
					: app === "TextEdit"
						? "/System/Applications/TextEdit.app"
						: "/Applications/Safari.app",
			);
			signal.throwIfAborted();
			inputs.push({
				action: "open_app",
				x: 0,
				text: app,
				at: performance.now(),
			});
			// `open` answers the same whether or not the app comes forward.
			if (two) {
				switchTo(app as App);
				reply(null, "");
				return { stdin: { on: noop, end: noop } };
			}
			// The app the task started in keeps its own process and window.
			const back = returnsToFirstApp && app === "Safari";
			frontWindow = back ? 30 : 32;
			frontBundle =
				app === "Sketch Pad" ? "example.sketch" : `com.apple.${app}`;
			activateFixture(back ? 42 : 43);
			reply(null, "");
			return { stdin: { on: noop, end: noop } };
		}
		if (!file.includes("/mac-control/"))
			throw Error(`Unexpected helper: ${file}`);
		return {
			stdin: {
				on: noop,
				end(data: string) {
					if (slowCapture && mode?.startsWith("plan-")) {
						const ms = slowCapture;
						slowCapture = 0;
						void Bun.sleep(ms).then(() => this.end(data));
						return;
					}
					if (mode === "window-text" && textReads.push(args))
						return reply(null, JSON.stringify(windowTexts));
					if (mode === "wait-screen-alert") {
						void (screenAlert ?? Promise.resolve("none")).then((result) =>
							reply(null, result),
						);
						return;
					}
					if (mode === "screen-alert-visible")
						return reply(
							null,
							inspectionFailure === "lateScreenAlert" ? "visible" : "none",
						);
					if (
						mode === "front" ||
						mode === "focus" ||
						mode === "plan-front" ||
						mode === "plan-focus"
					) {
						const app = `${frontPid}\n${frontPid === process.pid ? "Tedix" : frontBundle.replace(/^com\.apple\./, "").replace("test.fixture", "Fixture")}\n${frontWindow}\n${frontBundle}`;
						// With no window the helper prints no frame.
						return reply(
							null,
							frontWindow
								? `${app}\n${frontWindow === 31 ? sharedWindowRect : "0,0,800,600"}\n${fixtureFocus}`
								: app + (mode.startsWith("plan-") ? "\n-" : ""),
						);
					}
					if (mode === "activate") {
						if (args.length === 3) {
							keyboardHandoffs.push(args);
							return reply(null, "");
						}
						expect(args[0]).toBe("31");
						expect(frontPid).toBe(process.pid);
						activateFixture(42);
						if (activation === "panel") {
							frontWindow = 31;
							return reply(null, "");
						}
						const finish = () =>
							reply(
								Object.assign(Error("not front"), {
									code: activation === "ambiguous" ? 1 : 3,
								}),
								activation === "ambiguous"
									? "Select the window in its app"
									: "Find panel has focus",
							);
						if (activation === "stopActivation") {
							heldActivation = { signal, finish };
							return;
						}
						return finish();
					}
					if (two && (mode === "window" || mode === "plan-window")) {
						const app = args[0] === "32" ? "TextEdit" : "Safari";
						return reply(
							null,
							`${windows[app].pid}\n${app}\n${args[0]}\ncom.apple.${app}\n0,0,800,600\n${fixtureFocus}`,
						);
					}
					if (two && mode === "destination") {
						const [, x, , window] = args;
						if (window === "0") return reply(null, String(windowAt(Number(x))));
						inputs.push({
							action: "raise",
							x: Number(x),
							window: Number(window),
							text: "",
							at: performance.now(),
						});
						// The helper's own words when the window stays behind.
						return switchTo(window === "32" ? "TextEdit" : "Safari")
							? reply(null, "")
							: reply(Error("Window changed"), "Window changed");
					}
					if (two && mode === "inspect" && frontApp() === noteApp())
						return reply(
							null,
							two.sheet && inputs.some(({ text }) => text === "cmd+s")
								? "dialog:save\n\nAXTextField\nsave-panel"
								: "fixture-control\n\nAXTextArea\ndocument" +
										(privateField ? " private" : ""),
						);
					if (mode === "window" && args[0] === "30")
						return reply(
							null,
							"42\nFixture\n30\ntest.fixture\n0,0,800,600\nfield-a",
						);
					if (mode === "window" || mode === "plan-window")
						return reply(
							null,
							`42\nFixture\n31\ntest.fixture\n${sharedWindowRect}\n${fixtureFocus}`,
						);
					if (mode === "restore") {
						const [own, pid, window, bounds] = args;
						if (
							Number(own) !== frontPid ||
							Number(pid) !== (two ? windows[frontApp()].pid : 42) ||
							Number(window) !== frontWindow ||
							(bounds !== "0,0,800,600" && bounds !== "any")
						)
							return reply(Error("Window changed"), "Window changed");
						signal.throwIfAborted();
						restored.push(Number(window));
						activateFixture(Number(pid));
						return reply(null, "");
					}
					if (mode === "keyboard") return reply(null, String(frontPid));
					if (
						madeUp &&
						(mode === "inspect" || !mode) &&
						JSON.parse(data).action === "press"
					) {
						const { action, x, window, text, target } = JSON.parse(data);
						const [line = ""] = Bun.spawnSync([
							madeUp.binary,
							"press",
							`keys=${text}`,
							...madeUp.control,
						])
							.stdout.toString()
							.split("\n");
						const [, fingerprint, label] = /^(\S+=) (.*)$/.exec(line) ?? [];
						if (!fingerprint) return reply(Error(line), line);
						if (mode)
							return reply(
								null,
								`${fingerprint}\n${label === "-" ? "" : label}\nAXButton`,
							);
						if (target !== fingerprint) {
							madeUp.changed++;
							return reply(Error("Control changed"), "Control changed");
						}
						inputs.push({ action, x, window, text, at: performance.now() });
						return reply(null, "Selected.");
					}
					if (coveredClick && (mode === "inspect" || !mode)) {
						const { x, y, target } = JSON.parse(data);
						if (toolbarCovers(x, y))
							return reply(Error("Tedix covers the target"), "Focus changed");
						if (!mode) expect(target).toBe("fixture-control");
					}
					if (
						mode === "inspect" &&
						focused &&
						JSON.parse(data).text === "space"
					)
						return reply(
							null,
							`fixture-control\n${focused.label}\n${focused.role}`,
						);
					if (mode === "inspect" && inspectionFailure) {
						if (inspectionFailure === "screenRecordingRefused")
							screenAccess = "denied";
						return reply(Error("Control changed"), "Control changed");
					}
					if (mode === "inspect")
						return protectedControl
							? reply(Error("Secure input"), "Secure input")
							: reply(
									null,
									`fixture-control\n${controlName}\nAXWebArea` +
										// The note's body field is marked as private.
										(JSON.parse(data).text === "Hello" ? "\nprivate" : ""),
								);
					if (mode) throw Error(`Unexpected input helper mode: ${mode}`);
					const { action, x, window, text } = JSON.parse(data) as {
						action: string;
						x: number;
						window?: number;
						text: string;
					};
					if (refuseFirstPasteStep && text === "cmd+down") {
						refuseFirstPasteStep = false;
						return reply(Error("Refused"), "Focus changed");
					}
					if (replaceOnFirstReturn && (text === "enter" || text === "space")) {
						replaceOnFirstReturn = false;
						return reply(Error("Control changed"), "Control changed");
					}
					// Record input dispatched by the fixture even if its signal is already aborted.
					inputs.push({ action, x, window, text, at: performance.now() });
					signal.throwIfAborted();
					const result = noteInput?.(action, text) ?? "Selected.";
					if (result instanceof Error) reply(result, "");
					else reply(null, result);
				},
			},
		};
	},
}));

async function until(check: () => boolean, description: string, limit = 2500) {
	const deadline = performance.now() + limit;
	while (!check()) {
		if (performance.now() >= deadline)
			throw Error(`Waiting for ${description}`);
		await Bun.sleep(5);
	}
}

/** The language of the panel in the next replay. */
let language = "en-US";
/** What the panel showed at each stop of a German replay. */
const seen: string[] = [];

/** Every text a person can read or hear in the panel right now. */
function visibleText(root: {
	nodeType: number;
	textContent: string | null;
	childNodes: ArrayLike<unknown>;
	getAttribute?: (name: string) => string | null;
	hasAttribute?: (name: string) => boolean;
	tagName?: string;
}): string[] {
	if (root.nodeType === 3) return [root.textContent ?? ""];
	if (
		root.hasAttribute?.("hidden") ||
		["STYLE", "SCRIPT", "SVG"].includes(root.tagName?.toUpperCase() ?? "")
	)
		return [];
	const own = ["title", "aria-label", "placeholder"].map(
		(name) => root.getAttribute?.(name) ?? "",
	);
	return [
		...own,
		...Array.from(root.childNodes).flatMap((node) =>
			visibleText(node as Parameters<typeof visibleText>[0]),
		),
	]
		.map((text) => text.replace(/\s+/g, " ").trim())
		.filter(Boolean);
}

let desktopCase: {
	task: string;
	step: [action: string, text: string];
	sent: string[];
};
type WatchIntent = {
	words: string;
	source: "typed" | "spoken";
	until?: string;
	decoy?: string;
	result:
		| "question"
		| "clarify"
		| "cannot"
		| "tell"
		| "stop"
		| "cancel"
		| { task: string };
};

/** How a voice session's sharing can end without the person ending it. */
type VoiceEnd =
	| "Track"
	| "Picture"
	| "Microphone"
	| "Stopped"
	| "Dismissed"
	| "Retried";

/** How a session ends after a stop refusal that only the caption showed. */
type CaptionEnd =
	| "Track"
	| "Picture"
	| "Microphone"
	| "Stopped"
	| "Typed"
	| "Jobs";

const correctionScenarios = [
	"W1",
	"W6",
	"W12",
	"L1",
	"Controls",
	"LateTypedStep",
	"LateSpokenStep",
	"LateStatus",
	"LateOverlap",
	"LateTwoSteps",
	"LateEscape",
	"LateTypedReplacement",
] as const;

const afterUnmute = {
	ClosedBox: "and then click the pear",
	OpenBox: "Klick auch die Birne an",
	LatePlan: 'Also click the pear labeled "too"',
	LongHold: "Could you tap the pear in addition, please?",
	German: "Könntest du bitte außerdem die Birne anklicken?",
	Spoken: "And then click the pear",
	Plain: "Click the pear.",
} as const;

const localCallOffCases = {
	english: ["Please disregard my earlier request.", "drop"],
	german: ["Ach, vergiss die Anfrage.", "drop"],
	negated: ["Oh, don’t scratch that.", "keep"],
	negatedGerman: ["Ach, das nehme ich nicht zurück.", "keep"],
	quoted: ["Type “disregard my earlier request”.", "plan"],
	replacement: ["Click the orange instead.", "plan"],
} as const;

async function replay(
	scenario:
		| WatchIntent
		| "voice"
		| "liveVoice"
		| "setupSignedOut"
		| "setupCloud"
		| "setupCloudUnavailable"
		| "setupLocal"
		| "setupNoModel"
		| "setupOfflineModel"
		| "screenAlert"
		| "noScreenAlert"
		| "noScreenRecording"
		| "lateScreenAlert"
		| "screenRecordingRefused"
		| "changedTarget"
		| "captureRetry"
		| "voiceDraft"
		| "directLaunch"
		| "crossAppCopy"
		| "typedCorrection"
		| "noTarget"
		| "timeout"
		| "idleStop"
		| "shortcut"
		| "stop"
		| "obscured"
		| "readQuestion"
		| "readWatch"
		| "questionAction"
		| "ambiguous"
		| "coveredClick"
		| "keptApproval"
		| "panel"
		| "stopActivation"
		| "wordEffect"
		| "twoWindows"
		| "lesson"
		| "overlayMouse"
		| "lessonWindowMoved"
		| "lessonPending"
		| "lessonDeclared"
		| "lessonWatch"
		| "lessonJob"
		| "lessonUnansweredJob"
		| "lessonUnansweredWatch"
		| "lessonUnansweredJobAction"
		| "lessonUnansweredWatchAction"
		| "lessonPriorWatch"
		| "lessonPriorWatchStop"
		| "lessonControls"
		| "lessonLateStop"
		| "lessonSessionStopReplaced"
		| "lessonSessionStopAsked"
		| "lessonSessionStopEarly"
		| "lessonSessionStopPaused"
		| "lessonSessionStopOtherJob"
		| "lessonSessionStopRepeated"
		| "lessonSessionStopConfirmed"
		| "lessonSessionStopEnded"
		| "lessonSessionStopCancelled"
		| "lessonSessionStopNextSession"
		| "lessonSessionStopScreenLost"
		| "lessonSessionStopOnTime"
		| "lessonSessionStopOnTimeTwo"
		| "lessonSessionStopOnTimeConfirmed"
		| "lessonSessionStopOnTimeWatch"
		| "lessonSessionStopUnordered"
		| "lessonSessionStopArrived"
		| `lessonVoiceEnd${VoiceEnd}${"" | "Muted"}`
		| `lessonCaptionStop${CaptionEnd}`
		| `lessonSessionStopRetry${"" | "Mixed" | "Overtaken" | "Dismissed" | "AfterEnd" | "ScreenLost"}`
		| `lessonSessionStopDismissed${"Before" | "After" | "Newer" | "Again" | "Stop" | "Session"}`
		| `lessonSessionStopHandoff${"One" | "Two" | "Older" | "Newer" | "Stays"}`
		| "lessonFailed"
		| "lessonCapture"
		| "lessonCorrectedFailure"
		| "lessonCorrectedCapture"
		| "lessonTyped"
		| "lessonTypedControls"
		| "lessonTypedRunning"
		| "lessonWaitingInput"
		| "lessonEmptyFinal"
		| "lessonIdleCommand"
		| "lessonTypedLesson"
		| "lessonTypedJob"
		| "lessonHeldStart"
		| "lessonSessionHeld"
		| "lessonSessionLesson"
		| "lessonSessionTask"
		| "lessonSessionWatch"
		| "lessonSessionKeep"
		| "lessonSessionOff"
		| "lessonScreenHandoff"
		| `lessonStopReceipt${"Running" | "Finished" | "Unconfirmed" | "Stopped"}`
		| "lessonOffTask"
		| "lessonOffWatch"
		| "lessonOffLesson"
		| "lessonPairs"
		| "lessonSessionPairs"
		| "lessonFollowOn"
		| "lessonReplacement"
		| `lessonQueuedAfterMute${"Plain" | "ClosedBox" | "OpenBox" | "PendingSpeech" | "LatePlan" | `Unmuted${keyof typeof afterUnmute}`}`
		| `lessonQueuedAdditiveMarkers${"Spoken" | "Typed"}`
		| `lessonQueuedPendingScope${"Spoken" | "Typed"}`
		| `lessonQueuedReplacement${"Typed" | "Spoken"}`
		| `lessonQueuedCallOff:${"typed" | "spoken"}:${keyof typeof localCallOffCases}`
		| `lessonQueuedEditing${(typeof correctionScenarios)[number]}`
		| `lessonQueued${"After" | "Conditional" | "Unpunctuated" | "Additive" | "Clarification" | "SpokenJobs" | "TypedJobs" | "JobEffects" | "JobStarts" | "NegatedJobs" | "JobSelection" | "MutedJobs" | "EndedSpokenJob" | "EndedTypedJob"}`
		| "lessonBlocked"
		| "lessonGone"
		| "lessonDrawn"
		| "lessonInkFocus"
		| "note"
		| "desktop"
		| "foregroundJob"
		| "backgroundJob",
	delayed?: {
		step: "click" | "type" | "press";
		change:
			| "focus"
			| "content"
			| "same"
			| "noise"
			| "stop"
			| "noFocus"
			| "noFrame"
			| "stopFrame"
			| "move"
			| "takeover"
			| "changedTarget"
			| "pauseTimeout"
			| "lateContent"
			| "neverFocus";
	},
	/** As in Nightly: no approval card. "refused": the Mac protects the control. */
	acts?: "runs" | "refused",
	noteCase?: "unverified" | "takeover" | "takeoverContinue" | "windowChanged",
	routineWindow?: "editor" | "terminal",
	/** A program asked, not the person. How the first card for Return is met. */
	agent?: {
		answer: "allow" | "deny" | "expire" | "stop";
		/** The person ticked "allow this task in the current window". */
		window?: boolean;
		/** Space instead of Return, on the control the Mac reports as focused. */
		space?: { role: string; label: string };
	},
	spokenStop?:
		| "beforeEnd"
		| "afterEnd"
		| "politeQuestion"
		| "dashPlease"
		| "noOnset"
		| 600
		| 1100
		| "sound"
		| "mute"
		| "idle"
		| "followUp"
		| "handoff600"
		| "handoff1100"
		| "ambiguous600"
		| "ambiguous1100"
		| "splitHandoff"
		| "pendingAllow"
		| "pendingAutomatic"
		| "callOffCard"
		| "callOffPlanning"
		| {
				afterHandoff: readonly [string, ...string[]];
				onset: boolean;
				plan?: "card-open" | "late";
				outcome?: "addition" | "continue" | "stop";
		  }
		| "nothingPending"
		| "idleNoiseReply"
		| {
				/** A request, then these words, and only then is it asked for. */
				late: {
					off: string[];
					/** The words come with a new mic onset. */
					onset?: boolean;
					/** Quiet between the request and the words. */
					pause?: number;
					/** From the words to the delegation. */
					after?: number;
					/** The delegation comes after the first fragment. */
					during?: boolean;
					/** The words are a valid continuation. */
					keep?: boolean;
					/** Nothing was asked for before the words, nor for them. */
					idle?: boolean;
					/** The words are held for asking, not taken for a call-off. */
					unsure?: boolean;
				};
		  }
		| "splitSoundWithOnset"
		| "splitSoundWithStop"
		| "splitSoundSlow"
		| {
				/** Live words while a typed watch stands. */
				watch: {
					/** Heard before and after a new mic onset. */
					sound?: [string, string];
					/** One delivery of the sound only: nothing is held. */
					oneOnset?: boolean;
					/** A spoken request is under way beside the watch. */
					pending?: boolean;
					/** The held words call the watch off. */
					ends?: boolean;
				};
		  }
		| {
				/** A note that never closes, heard with nothing to cancel. */
				idle: string[];
				onset?: boolean;
		  }
		| {
				/** Transcript pieces of words in a sound note that never closes. */
				unclosed: string[];
				onset?: boolean;
		  }
		| {
				doubt: "freshSpeech";
				at: number;
				note?: "closed" | "no-stop" | "pointer";
		  }
		| {
				doubt: "move" | "click" | "crossing" | "delegation" | "review";
				at: number;
		  }
		| {
				/** Takeovers while the delegated request is planned. */
				pauses: ("move" | "click")[];
				then?:
					| "newer"
					| "stop"
					| "spoken"
					/** Spoken once the task has gone on again. */
					| "spokenAfter"
					| "saidStop"
					| "muted"
					| "command"
					| "typedCommand";
		  },
) {
	const watchIntent = typeof scenario === "object" ? scenario : undefined;
	const windowLesson = scenario === "lessonWindowMoved";
	const mode = windowLesson
		? "overlayMouse"
		: typeof scenario === "string"
			? scenario
			: "watchIntent";
	coveredClick = mode === "coveredClick";
	protectedControl = acts === "refused";
	inspectionFailure =
		mode === "lateScreenAlert" ||
		mode === "screenRecordingRefused" ||
		mode === "changedTarget"
			? mode
			: undefined;
	controlName = mode === "keptApproval" ? "Apple" : "";
	replaceOnFirstReturn = mode === "keptApproval";
	const alert = Promise.withResolvers<string>();
	screenAlert =
		mode === "screenAlert" ||
		mode === "noScreenAlert" ||
		mode === "captureRetry"
			? alert.promise
			: undefined;
	const readOnly = mode === "readQuestion" || mode === "readWatch";
	fixtureFocus = delayed?.change === "neverFocus" ? "-" : "field-a";
	let shade = 160;
	/** Another control now sits where the click goes. */
	let replaced = false;
	let freeze = false;
	let frameTimer: (() => void) | undefined;
	activation =
		mode === "ambiguous" || mode === "panel" || mode === "stopActivation"
			? mode
			: undefined;
	if (
		readOnly ||
		mode === "questionAction" ||
		mode === "obscured" ||
		windowLesson
	)
		activation = "obscured";
	heldActivation = undefined;
	slowCapture = 0;
	ipc.mockClear();
	log.mockClear();
	agentFinished.mockClear();
	// Nothing but the desktop: the panel is in front and no window is.
	const empty = mode === "desktop";
	frontPid = mode === "noTarget" || empty ? process.pid : 42;
	frontWindow = empty ? 0 : 30;
	frontBundle =
		routineWindow === "terminal"
			? "com.apple.Terminal"
			: mode === "crossAppCopy"
				? "com.apple.Safari"
				: "test.fixture";
	inputs.length = restored.length = keyboardHandoffs.length = 0;
	refuseFirstPasteStep = mode === "crossAppCopy";
	returnsToFirstApp = mode === "crossAppCopy";
	const browser = new Window({
		settings: { disableJavaScriptEvaluation: true },
	});
	const page = await readFile(
		new URL("../mac-assist.html", import.meta.url),
		"utf8",
	);
	browser.document.write(page);
	Object.defineProperty(browser.navigator, "language", { value: language });
	const globals = new Map<PropertyKey, PropertyDescriptor | undefined>();
	function replace(target: object, key: string, value: unknown) {
		const previous = Object.getOwnPropertyDescriptor(target, key);
		if (target === globalThis) globals.set(key, previous);
		Object.defineProperty(target, key, { configurable: true, value });
		return () => {
			if (previous) Object.defineProperty(target, key, previous);
			else Reflect.deleteProperty(target, key);
		};
	}
	for (const key of ["document", "navigator", "location"] as const)
		replace(globalThis, key, browser[key]);
	replace(globalThis, "Option", function (text: string, value: string) {
		const option = browser.document.createElement("option");
		option.text = text;
		option.value = value;
		return option;
	});
	replace(globalThis, "window", browser);
	replace(
		globalThis,
		"ResizeObserver",
		class {
			observe = noop;
		},
	);
	replace(globalThis, "speechSynthesis", { cancel: noop });
	globals.set(
		"macVoice",
		Object.getOwnPropertyDescriptor(globalThis, "macVoice"),
	);
	const restorePlatform = replace(process, "platform", "darwin");
	const restoreVersion = replace(process, "getSystemVersion", () => "26.0.0");

	const pixels = (width: number, height: number) =>
		new Uint8ClampedArray(width * height * 4).fill(160);
	const word = [
		"#.......#.",
		"#.........",
		"#.......#.",
		"####....#.",
		"#...#...#.",
		"#...#...#.",
		"#...#...#.",
		"#...#...#.",
	];
	let wordVisible = false;
	function screenPixels(width: number, height: number) {
		const data = pixels(width, height);
		if (!wordVisible) return data;
		// Box-average a tiny, low-contrast word in a 1920-pixel-wide picture.
		const scale = width / 1920;
		for (const [y, row] of word.entries()) {
			for (let x = 0; x < row.length; x++) {
				if (row[x] !== "#") continue;
				const i =
					(Math.floor((600 + y) * scale) * width +
						Math.floor((400 + x) * scale)) *
					4;
				data.fill(data[i]! - 32 * scale ** 2, i, i + 3);
			}
		}
		return data;
	}
	const jpeg = encode({ width: 64, height: 48, data: pixels(64, 48) });
	const frame = `data:image/jpeg;base64,${Buffer.from(jpeg.data).toString("base64")}`;
	const noteJpeg = encode({
		width: 64,
		height: 48,
		data: pixels(64, 48).fill(96),
	});
	const noteFrame = `data:image/jpeg;base64,${Buffer.from(noteJpeg.data).toString("base64")}`;
	const redrawnJpeg = encode({
		width: 64,
		height: 48,
		data: pixels(64, 48).fill(176),
	});
	const redrawnFrame = `data:image/jpeg;base64,${Buffer.from(redrawnJpeg.data).toString("base64")}`;
	let redrawn = false;
	const picture = () =>
		two && frontApp() === "TextEdit"
			? redrawn
				? redrawnFrame
				: noteFrame
			: frame;
	/** The apps whose pictures the planner got, and what the note was given. */
	const pictured: string[] = [];
	const pasted: string[] = [];
	if (two) {
		// No monitor yet: the controller starts it.
		const source = two.source ?? "Safari";
		frontPid = windows[source].pid;
		frontWindow = windows[source].window;
		frontBundle = `com.apple.${source}`;
	}
	class SyntheticCanvas {
		constructor(
			public width: number,
			public height: number,
		) {}
		private replaced = false;
		getContext() {
			return {
				drawImage: (source: { replaced?: boolean }) => {
					this.replaced =
						mode === "lessonInkFocus" ? replaced : !!source?.replaced;
				},
				getImageData: () => {
					if (appeared)
						return { data: pixels(this.width, this.height).fill(32) };
					if (decoyVisible)
						return { data: pixels(this.width, this.height).fill(64) };
					const data =
						noteCase === "unverified" || two?.navigates
							? pixels(this.width, this.height).fill(shade)
							: screenPixels(this.width, this.height);
					// Upright stripes: outlines the planned picture didn't have.
					if (this.replaced)
						for (let i = 0; i < data.length; i += 4)
							if ((i / 4) % 4 < 2) data.fill(0, i, i + 3);
					return { data };
				},
			};
		}
	}
	replace(globalThis, "OffscreenCanvas", SyntheticCanvas);
	const callbacks = new Map<number, VideoFrameRequestCallback>();
	let callbackId = 0;
	let frameLag = 0;
	// Happy DOM shares media prototypes across windows. Keep this fixture local.
	const create = browser.document.createElement.bind(browser.document);
	Object.defineProperty(browser.document, "createElement", {
		value(tag: string, options?: { is?: string }) {
			const element = create(tag, options);
			if (tag === "canvas") {
				const image = pixels(64, 48);
				Object.assign(element, {
					getContext: () => ({
						drawImage: () => {
							Object.assign(element, { replaced });
							image.fill(
								redrawn ? 176 : picture() === noteFrame ? 96 : shade,
								400,
								656,
							);
						},
						getImageData: () => ({ data: image }),
					}),
					toDataURL: picture,
				});
			}
			if (tag === "video")
				Object.defineProperties(element, {
					videoWidth: { value: mode === "wordEffect" ? 1920 : 64 },
					videoHeight: { value: mode === "wordEffect" ? 1080 : 48 },
					play: { value: async () => {} },
					requestVideoFrameCallback: {
						value: (fn: VideoFrameRequestCallback) => {
							callbacks.set(++callbackId, fn);
							return callbackId;
						},
					},
					cancelVideoFrameCallback: {
						value: (id: number) => callbacks.delete(id),
					},
				});
			return element;
		},
	});
	const presentFrame = () => {
		if (freeze) return;
		const ready = [...callbacks.values()];
		callbacks.clear();
		const now = performance.now();
		for (const callback of ready)
			callback(now, {
				captureTime: now - frameLag,
				presentationTime: now,
			} as VideoFrameCallbackMetadata);
	};
	const tick = setInterval(presentFrame, 16);
	let captureAttempts = 0;
	const track = Object.assign(new EventTarget(), {
		stop: mock(noop),
		clone: () => ({ applyConstraints: async () => {}, stop: noop }),
	});
	const microphone = Object.assign(new EventTarget(), {
		enabled: true,
		stop: mock(noop),
	});
	Object.defineProperty(browser.navigator, "mediaDevices", {
		value: {
			getDisplayMedia: async () => {
				if (++captureAttempts === 1 && mode === "captureRetry")
					throw Error("Could not start capture");
				return Object.assign(new browser.MediaStream(), {
					getTracks: () => [track],
					getVideoTracks: () => [track],
					getAudioTracks: () => [],
				});
			},
			getUserMedia: async () =>
				Object.assign(new browser.MediaStream(), {
					getTracks: () => [microphone],
					getAudioTracks: () => [microphone],
				}),
		},
	});
	const processor = {
		connect: noop,
		disconnect: noop,
		onaudioprocess: null as ((event: object) => void) | null,
	};
	const channel = Object.assign(new EventTarget(), {
		readyState: "open",
		send: mock((_data: string) => {}),
	});
	const closePeer = mock(noop);
	if (mode === "liveVoice") {
		replace(
			globalThis,
			"MediaStream",
			class extends browser.MediaStream {
				// happy-dom has none, and ending a session stops every stream.
				getTracks() {
					return [];
				}
			},
		);
		replace(globalThis, "RTCRtpSender", { getCapabilities: () => undefined });
		replace(
			globalThis,
			"RTCPeerConnection",
			class extends EventTarget {
				iceGatheringState = "complete";
				localDescription = { sdp: "offer" };
				addTransceiver = noop;
				createDataChannel = () => channel;
				createOffer = async () => this.localDescription;
				setLocalDescription = async () => {};
				setRemoteDescription = async () => {};
				close = closePeer;
			},
		);
	}
	replace(
		globalThis,
		"AudioContext",
		class {
			createMediaStreamSource = () => ({ connect: noop, disconnect: noop });
			createScriptProcessor = () => processor;
			resume = async () => {};
			close = async () => {};
		},
	);
	const audio = (level = 0) =>
		processor.onaudioprocess?.({
			inputBuffer: { getChannelData: () => new Float32Array(1024).fill(level) },
		});
	const say = async (...events: SpeechEvent[]) => {
		for (const event of events) recognizer.write(JSON.stringify(event) + "\n");
		audio(events.some((event) => event.type === "speech_started") ? 0.1 : 0);
		await Bun.sleep(0);
	};
	const started = (utterance: number): SpeechEvent => ({
		type: "speech_started",
		utterance,
	});
	const words = (
		type: "partial" | "final",
		utterance: number,
		text: string,
	): SpeechEvent => ({
		type,
		utterance,
		text,
		language: "en-US",
	});
	const pear = "Choose the pear";
	const apple = "Choose the apple";
	const readingTasks = {
		readQuestion: "Which fruit is shown?",
		readWatch: "Tell me when the apple appears",
		questionAction: "Can you see the apple and select it?",
	};
	const launchTest = mode === "directLaunch";
	const typedTask = empty
		? desktopCase.task
		: two
			? two.task
			: mode === "directLaunch"
				? "Open Sketch Pad and save the document."
				: mode === "wordEffect"
					? 'Type "hi".'
					: mode === "note"
						? "Update the title and body of the current note to Draft and Hello."
						: mode === "crossAppCopy"
							? "Copy the name and city from Safari into the open TextEdit note, separated by a space."
							: readOnly || mode === "questionAction"
								? readingTasks[mode]
								: apple;
	const noteEdits: string[] = [];
	let destination = "";
	if (mode === "crossAppCopy")
		noteInput = (action, text) => {
			if (text === "cmd+c")
				fixtureClipboard = fixtureClipboard ? "Paris" : "Ada";
			if (text === "cmd+v") destination += fixtureClipboard;
			if (action === "type") {
				destination += text;
				return "Text inserted.";
			}
			return "Selected.";
		};
	if (two) {
		const values = two.copies?.slice() ?? ["Ada", "Paris"];
		noteInput = (action, text) => {
			if (action === "type" && two?.afterPause) inputMonitor.write("input\n");
			if (action === "type" && two?.moved) return Error("Control changed");
			if (action === "type" && two?.receipt !== undefined) return two.receipt;
			if (text === "cmd+c" && (two?.copies || frontApp() !== noteApp())) {
				const copied = values.shift();
				if (copied !== undefined) fixtureClipboard = copied;
			}
			if (text === "cmd+v" && frontApp() === noteApp())
				pasted.push(fixtureClipboard);
			return action === "type" ? "Text inserted." : "";
		};
	}
	if (mode === "wordEffect")
		noteInput = () => {
			wordVisible = true;
			presentFrame();
			return "Text inserted.";
		};
	if (two?.navigates)
		noteInput = () => {
			shade -= 60;
			presentFrame();
			return "";
		};
	if (mode === "note")
		noteInput = (action, text) => {
			shade -= 30;
			if (action === "click") {
				if (noteCase?.startsWith("takeover")) inputMonitor.write("move\n");
				return "It is empty now.";
			}
			if (noteCase === "windowChanged") {
				frontWindow++;
				return Error("Input helper timed out");
			}
			noteEdits.push(text);
			if (noteCase === "unverified" && text === "Hello") return "";
			return "Text inserted.";
		};
	const visibleAnswer = "The shared window shows an apple.";
	const plum = "Choose the plum";
	const followUp = "After that, choose the plum.";
	const combined = `${pear}\nWhen that is finished: ${followUp}`;
	const afterApple = "Now choose the plum next to that result";
	const orange = "Choose the orange";
	const peach = "Choose the peach";
	const fig = "Type 7+8=, then confirm";
	const lime = "No, the lime";
	const draft = "Open Safari and scroll down, then type pear";
	const revised = "Open Safari and scroll down, then move to the footer";
	const final = "Open Safari and scroll down, then type apple";
	const revisedPlan = Promise.withResolvers<void>();
	const oldPlan = Promise.withResolvers<void>();
	const stoppedPlan = Promise.withResolvers<void>();
	const figNext = Promise.withResolvers<void>();
	/** What each next look at the screen answers, and how often it was asked. */
	const looks: ("failed" | "blocked" | "done" | "late")[] = [];
	const lateLook = Promise.withResolvers<void>();
	let looked = 0;
	/** The next plan fails too, as in an outage. */
	let planFails = false;
	/** The first plan of each lesson request waits for this. */
	let holdLesson: ReturnType<typeof Promise.withResolvers<void>> | undefined;
	/** What the lesson request is answered with, instead of a step. */
	let declares: "blocked" | "wait" | undefined;
	let lessonDone = false;
	/** The held plan is then rejected. */
	let rejectHeld = false;
	/** What the person watches for has happened. */
	let appeared = false;
	let decoyVisible = false;
	let watchChecks = 0;
	const watchLooks: string[] = [];
	const plans: {
		task: string;
		steps: string[];
		signal?: AbortSignal | null;
	}[] = [];
	const coordinates = new Map([
		[pear, 250],
		[apple, coveredClick ? 500 : 750],
		[plum, 500],
		[combined, 500],
		// Words over a task that had no reply yet are planned with it.
		[`${pear}\nThat got no reply yet. They then said: ${apple}`, 750],
		[afterApple, 500],
		[orange, 450],
		[peach, 600],
		[fig, 400],
		[lime, 300],
	]);
	const late =
		typeof spokenStop === "object" && "late" in spokenStop
			? spokenStop.late
			: undefined;
	const lateTask = late && !late.idle ? `${pear}. ${late.off.join(" ")}` : "";
	if (lateTask) coordinates.set(lateTask, 250);
	if (late?.during) coordinates.set(`${pear}. ${late.off[0]}`, 250);
	const afterHandoff =
		typeof spokenStop === "object" && "afterHandoff" in spokenStop
			? spokenStop
			: undefined;
	const followOn =
		afterHandoff?.outcome === "addition"
			? `${pear}\nWhen that is finished: ${afterHandoff.afterHandoff.join("")}`
			: undefined;
	if (followOn) coordinates.set(followOn, 250);
	replace(globalThis, "fetch", async (url: string, init?: RequestInit) => {
		if (coveredClick && plans.length < 2)
			expect(toolbarCovers(500, 75)).toBe(plans.length === 0);
		expect(url).toBe("http://127.0.0.1:8080/v1/chat/completions");
		const content = JSON.parse(String(init?.body)).messages[1].content;
		two?.bodies?.push(String(init?.body));
		const takeover = two?.takeover;
		if (takeover && two!.bodies!.length === takeover.at) {
			if (takeover.change === "screen") redrawn = true;
			if (takeover.change === "focus") fixtureFocus += ":moved";
			inputMonitor.write(takeover.input);
			await until(
				() => takeover.input === "move\n" || !element("continue").hidden,
				"paused while planning",
				6000,
			);
		}
		if (two)
			pictured.push(
				content.at(-1).image_url.url === noteFrame ? "TextEdit" : "Safari",
			);
		else expect(content.at(-1).image_url.url).toBe(frame);
		const prompt = JSON.parse(content[0].text);
		const request: string = prompt.spokenRequest ?? prompt.request;
		const previousSteps: string[] = content.flatMap(
			({ text }: { text?: string }) => {
				const result = /^Running context result at \d+ ms: ([\s\S]*)$/.exec(
					text ?? "",
				);
				return result ? [result[1]!] : [];
			},
		);
		if (
			typeof spokenStop === "object" &&
			"watch" in spokenStop &&
			request.startsWith(
				"Only look at this picture. Do not act. The person waits for this",
			)
		)
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								action: appeared ? "done" : "wait",
								text: "The pear is there.",
							}),
						},
					},
				],
			});
		if (mode.startsWith("lesson") || watchIntent) {
			const answer = (step: object) =>
				Response.json({
					choices: [{ message: { content: JSON.stringify(step) } }],
				});
			const click = { action: "click", x: 750, y: 600, x2: 0, y2: 0 };
			const step = { ...click, text: "Click apple", routineEdit: true };
			if (
				request.startsWith(
					"Only look at this picture. Do not act. The person waits for this",
				)
			) {
				watchChecks++;
				if (watchIntent) watchLooks.push(request);
				if (appeared && watchIntent?.result === "cancel")
					await lateLook.promise;
				if (watchIntent?.result === "cannot")
					return answer({ action: "blocked", text: "Not visible here." });
				const decoyMatches =
					decoyVisible &&
					watchIntent?.decoy &&
					request.includes(JSON.stringify(watchIntent.decoy));
				return answer({
					action: appeared || decoyMatches ? "done" : "wait",
					text: "The pear is there.",
				});
			}
			if (request.startsWith("Only look at this picture.")) {
				looked++;
				const said = looks.shift() ?? "blocked";
				if (said === "late") await lateLook.promise;
				return said === "failed" || said === "late"
					? new Response("", { status: 500 })
					: answer({ action: said, text: "Looked" });
			}
			plans.push({ task: request, steps: previousSteps, signal: init?.signal });
			if (mode === "lessonDrawn") {
				const format = JSON.parse(String(init?.body)).response_format;
				expect(format.json_schema.schema.required).toContain("drawings");
				const drawings = [
					{
						kind: "box",
						id: `plan-${plans.length}`,
						x: 500,
						y: 250,
						x2: 750,
						y2: 500,
					},
				];
				if (!lessonDone) return answer({ ...step, showOnly: true, drawings });
				lessonDone = false;
				return answer({ action: "done", text: "That was all.", drawings });
			}
			if (watchIntent)
				return answer(
					inputs.length
						? { action: "done", text: "Read the display." }
						: { ...step, x: 250, text: "Click pear" },
				);
			// Without a first reply, only the planner can still tell from the
			// request it gets that the person wants to be shown.
			const unanswered =
				(mode === "lessonFailed" ||
					mode === "lessonCapture" ||
					mode === "lessonUnansweredJob" ||
					mode === "lessonUnansweredWatch" ||
					mode === "lessonPriorWatch" ||
					mode === "lessonControls" ||
					mode === "lessonTypedLesson" ||
					mode === "lessonTypedJob" ||
					mode === "lessonOffLesson") &&
				request.startsWith("How do I choose the apple?");
			if (request === "Open the vault")
				return answer({ action: "blocked", text: "Locked", showOnly: false });
			if (planFails) {
				planFails = false;
				return new Response("", { status: 500 });
			}
			if (lessonDone) {
				lessonDone = false;
				return answer({ action: "done", text: "That was all." });
			}
			// Only the lesson request declares it. Every other reply would click.
			const showOnly = request === "How do I choose the apple?" || unanswered;
			if (
				showOnly ||
				mode === "lessonTypedRunning" ||
				mode === "lessonWaitingInput" ||
				mode === "lessonEmptyFinal" ||
				mode === "lessonIdleCommand" ||
				mode === "lessonSessionTask" ||
				mode === "lessonSessionKeep" ||
				mode === "lessonSessionOff" ||
				mode === "lessonOffTask" ||
				mode === "lessonPairs" ||
				mode === "lessonSessionPairs" ||
				mode === "lessonFollowOn" ||
				mode === "lessonReplacement" ||
				mode.startsWith("lessonQueued")
			)
				await holdLesson?.promise;
			if (rejectHeld) {
				rejectHeld = false;
				return new Response("", { status: 500 });
			}
			if (showOnly && declares)
				return answer({
					action: declares,
					text: "Not there yet",
					x: 100,
					y: 100,
					x2: 300,
					y2: 300,
					showOnly,
				});
			if (mode === "lessonPairs" || mode === "lessonFollowOn") {
				const targets = request
					.split("\n")
					.map((line) =>
						line.includes("pear")
							? 250
							: line.includes("plum") ||
								  line.includes("orange") ||
								  line.includes("settings")
								? 500
								: 750,
					);
				const x = targets[inputs.length];
				return answer(
					x === undefined
						? { action: "done", text: "The requested steps are done." }
						: { ...step, x, text: `Click target ${x}` },
				);
			}
			if (mode.startsWith("lessonQueued")) {
				const targets =
					/^(lessonQueuedAdditiveMarkers|lessonQueuedAfterMute|lessonQueuedPendingScope)/.test(
						mode,
					)
						? request.split("\n").flatMap((line) => {
								if (/\bthen the fig$/i.test(line)) return [250, 625];
								if (/\b(?:pear|birne)\b/i.test(line)) return [250];
								if (/\borange\b/i.test(line)) return [500];
								return [750];
							})
						: request === "click the pear"
							? [undefined, 250]
							: [
									(mode.startsWith("lessonQueuedReplacement") ||
										mode.startsWith("lessonQueuedEditing")) &&
									!request.startsWith(apple)
										? 500
										: 750,
									250,
									mode === "lessonQueuedEditingLateTwoSteps" ? 625 : 500,
								].slice(0, request.split("\n").length);
				const x = targets[inputs.length];
				return answer(
					x === undefined
						? { action: "done", text: "The requested steps are done." }
						: { ...step, x, text: `Click target ${x}` },
				);
			}
			return answer(
				inputs.length
					? { action: "done", text: "The apple is selected." }
					: { ...step, showOnly },
			);
		}
		plans.push({ task: request, steps: previousSteps, signal: init?.signal });
		if (empty) {
			const [action, text] = inputs.length
				? ["done", "Opened."]
				: desktopCase.step;
			const step = { action, text, x: 500, y: 600, x2: 0, y2: 0 };
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({ ...step, routineEdit: true }),
						},
					},
				],
			});
		}
		if (two) {
			// A last step stays the answer, as when a proposed end is checked.
			const { app, ...step } =
				two.plan[Math.min(plans.length, two.plan.length) - 1]!;
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								text: "",
								x: 0,
								y: step.x ? 600 : 0,
								x2: 0,
								y2: 0,
								routineEdit: true,
								...step,
							}),
						},
					},
				],
			});
		}
		if (mode === "crossAppCopy" || launchTest) {
			const [action, text] = launchTest
				? inputs.some((input) => input.text === "cmd+s")
					? ["done", "Saved"]
					: ["press", "cmd+s"]
				: ([
						["press", "cmd+c"],
						["open_app", "TextEdit"],
						["press", "cmd+down"],
						["press", "cmd+v"],
						["open_app", "Safari"],
						["press", "cmd+c"],
						["open_app", "TextEdit"],
						["type", " "],
						["press", "cmd+v"],
					][inputs.length] ?? ["done", "Both values were appended."]);
			// Back in the first app, the task knows it has written already.
			// After a second copy a second insertion is meant: no new note.
			if (inputs.length === 5)
				expect(
					previousSteps.filter((step) =>
						step.includes("already typed or pasted once"),
					),
				).toHaveLength(1);
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								action,
								text,
								x: 0,
								y: 0,
								x2: 0,
								y2: 0,
								routineEdit: true,
							}),
						},
					},
				],
			});
		}
		if (mode === "overlayMouse") {
			const step =
				windowLesson || plans.length < 3
					? { action: "click", text: `Click step ${plans.length}` }
					: { action: "done", text: "done: That was the last step." };
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								...step,
								x: 500,
								y: 600,
								x2: 0,
								y2: 0,
							}),
						},
					},
				],
			});
		}
		if (mode === "wordEffect")
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								action: "type",
								text: "hi",
								x: 220,
								y: 560,
								x2: 0,
								y2: 0,
								routineEdit: true,
								exactText: true,
								completes: true,
								copied: false,
							}),
						},
					},
				],
			});
		if (mode === "note") {
			const step = [
				{
					action: "click",
					x: 200,
					y: 400,
					text: "",
					then: [
						{ action: "type", text: "Draft", routineEdit: true, copied: false },
					],
				},
				{ action: "type", text: "Draft" },
				{
					action: "click",
					x: 200,
					y: 600,
					text: "",
					then: [
						{
							action: "type",
							text: "Hello",
							copied: false,
							routineEdit: true,
							completes: true,
						},
					],
				},
				{ action: "type", text: "Hello", completes: true },
				{ action: "done", text: "The note has a title and body." },
			][previousSteps.length];
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								x: 0,
								y: 0,
								x2: 0,
								y2: 0,
								routineEdit: true,
								copied: false,
								...step,
							}),
						},
					},
				],
			});
		}
		if (mode === "voiceDraft") {
			if (request === revised) await revisedPlan.promise;
			const step = (action: string, text = "", y2 = 0) => ({
				action,
				text,
				x: 500,
				y: 600,
				x2: 0,
				y2,
				routineEdit: true,
				copied: false,
			});
			const sent = (name: string) =>
				previousSteps.some((entry) =>
					entry.split("\n").some((line) => line.startsWith(name)),
				);
			const next =
				request === draft
					? !sent("Open Safari")
						? step("open_app", "Safari")
						: !sent("Scroll at ")
							? step("scroll", "", 500)
							: step("type", "pear")
					: request === revised
						? step("move")
						: !sent("Type in Safari")
							? step("type", "apple")
							: step("done", "Apple entered.");
			return Response.json({
				choices: [{ message: { content: JSON.stringify(next) } }],
			});
		}
		if (readOnly || mode === "questionAction") {
			expect(request).toContain("Only look at this picture. Do not act.");
			const step = readOnly
				? { action: "done", text: visibleAnswer }
				: { action: "click", x: 750, y: 600, text: "apple" };
			return Response.json({
				choices: [{ message: { content: JSON.stringify(step) } }],
			});
		}
		if (mode === "keptApproval") {
			// A routine click, Return, and another routine click.
			const [action, text, x] = [
				["click", "", 750],
				["press", madeUp?.keys ?? (agent?.space ? "space" : "enter"), 750],
				["click", "", 500],
				["done", "The apple is selected.", 0],
			][inputs.length]!;
			const step = { action, text, x, y: 600, x2: 0, y2: 0 };
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({ ...step, routineEdit: true }),
						},
					},
				],
			});
		}
		if (delayed || request === pear) await oldPlan.promise;
		if (request === peach) await stoppedPlan.promise;
		const followOnStep = request === followOn && inputs.length === 1;
		const selected =
			(request === lateTask && inputs.some(({ x }) => x === 250)) ||
			(!followOnStep &&
				previousSteps.filter(
					(entry) =>
						entry.includes("\nSelected.") &&
						(mode !== "typedCorrection" ||
							request !== lime ||
							entry.startsWith("click at 30%")),
				).length);
		if (mode === "typedCorrection" && request === apple && selected)
			return Response.json({
				choices: [
					{
						message: {
							content: JSON.stringify({
								action: "click",
								x: 400,
								y: 600,
								x2: 0,
								y2: 0,
								text: "",
								routineEdit: true,
							}),
						},
					},
				],
			});
		if (request === fig && selected) await figNext.promise;
		const step = selected
			? {
					action: "done",
					text: `The ${request === lime ? "lime" : "apple"} is selected.`,
				}
			: {
					action: delayed?.step ?? (request === fig ? "type" : "click"),
					x: followOnStep ? 500 : coordinates.get(request),
					y: coveredClick ? 75 : 600,
					x2: 0,
					y2: 0,
					text:
						delayed?.step === "press"
							? "enter"
							: request === fig || delayed?.step === "type"
								? "7+8="
								: "",
					routineEdit: true,
					copied: false,
				};
		return Response.json({
			choices: [{ message: { content: JSON.stringify(step) } }],
		});
	});
	const element = (id: string) =>
		browser.document.querySelector<InstanceType<typeof browser.HTMLElement>>(
			`#${id}`,
		)!;
	const look = () =>
		seen.push(
			...visibleText(
				browser.document.body as unknown as Parameters<typeof visibleText>[0],
			),
		);
	const listed = () =>
		[...element("did").querySelectorAll("h2, p, li")].map(
			(line) => line.textContent,
		);
	const calls = (name: string) =>
		ipc.mock.calls.filter(([channel]) => channel === `mac-assist:${name}`)
			.length;
	profile = await mkdtemp(join(tmpdir(), "mac-assist-replay-"));
	const preferences = join(profile, "mac-assist.json");
	try {
		noLocalModel = mode === "setupNoModel" || mode === "setupOfflineModel";
		if (mode === "setupLocal" || mode === "setupOfflineModel")
			await writeFile(
				preferences,
				JSON.stringify({ model: "Replay · fixture" }),
			);
		if (activation)
			await writeFile(preferences, JSON.stringify({ display: "window" }));
		overlays.length = 0;
		if (mode === "lessonDrawn") {
			displays = [display, { id: 2, bounds: side, workArea: side }];
			await writeFile(preferences, JSON.stringify({ display: 2 }));
		}
		if (windowLesson)
			displays = [
				display,
				{ id: 2, bounds: otherDisplay, workArea: otherDisplay },
			];
		const { createMacAssist } = await import("./mac-assist");
		if (
			mode.startsWith("lessonSessionStop") ||
			mode === "lessonQueuedJobEffects" ||
			mode === "lessonQueuedJobStarts" ||
			mode === "lessonQueuedJobSelection" ||
			mode === "lessonQueuedNegatedJobs" ||
			mode.startsWith("lessonStopReceipt")
		)
			jobServer = simulatedJobs();
		if (mode === "lessonScreenHandoff") jobServer = simulatedJobs(60_000);
		const openTedix = mock((_destination?: string) => {});
		const controller = createMacAssist(
			root,
			undefined,
			mode === "setupSignedOut"
				? () => "signed-out"
				: mode === "setupCloud" || mode === "setupCloudUnavailable"
					? () => ({
							session: {} as Electron.Session,
							page: mode === "setupCloud" ? "https://os.tedix.dev/" : "",
							email: "fixture@example.com",
						})
					: undefined,
			openTedix,
			undefined,
			acts ? "log" : "ask",
			mode === "typedCorrection"
				? () => ({ x: 990, y: 0, width: 26, height: 24 })
				: undefined,
		);
		shortcutAvailable =
			mode === "voice" || mode === "typedCorrection" || mode === "shortcut";
		controller.install();
		const sidebar =
			mode === "liveVoice" || (mode === "wordEffect" && !routineWindow);
		if (sidebar || mode === "noTarget") {
			// A stale window ID now belonging to another process must not be offered.
			frontPid = process.pid;
			frontMonitor.write(`${process.pid} ${sidebar ? 42 : 43} 30\n`);
			await Bun.sleep(0);
		}
		if (mode === "shortcut") {
			activateFixture(42);
			shortcuts.get(controlMacKeys.open)!();
			// Its final size from the start: nothing larger is ever shown.
			expect(panel.getBounds()).toMatchObject({
				x: bounds.width / 2 - 130,
				y: display.workArea.y,
				width: 260,
				height: 56,
			});
			expect(panel.webContents.getURL()).toEndWith("?shortcut=1");
			panel.emit("ready-to-show");
			await until(() => panel.show.mock.calls.length === 1, "shortcut shown");
			expect(panel.webContents.focus).toHaveBeenCalledTimes(1);
			expect(panel.showInactive).not.toHaveBeenCalled();
			browser.happyDOM.setURL(panel.webContents.getURL());
		} else if (agent) {
			const previous = panel;
			activateFixture(42);
			void requestFromAgent({
				task: apple,
				signal: new AbortController().signal,
				progress: noop,
				finish: agentFinished,
			});
			await until(() => panel !== previous, "agent request panel");
		} else controller.open();
		if (mode === "typedCorrection") {
			// The tray icon is at the far edge. The send and stop buttons must stay on screen.
			const bar = panel.getBounds();
			expect(bar.x + bar.width).toBe(display.workArea.width);
		}
		const run =
			(delayed ? `${delayed.step}-${delayed.change}` : mode) +
			(routineWindow ? "-routine-" + routineWindow : "") +
			(agent ? `-agent-${agent.answer}-${!!agent.window}` : "") +
			(agent?.space ? `-space-${agent.space.role}` : "") +
			(typeof spokenStop === "object" && "pauses" in spokenStop
				? `-pauses-${spokenStop.pauses.join("-")}-${spokenStop.then ?? "end"}`
				: typeof spokenStop === "object" && "watch" in spokenStop
					? `-watch-${++twoRuns}`
					: typeof spokenStop === "object" && "unclosed" in spokenStop
						? `-unclosed-${spokenStop.unclosed.join("").replace(/\W/g, "")}`
						: typeof spokenStop === "object" && "late" in spokenStop
							? `-late-${++twoRuns}`
							: typeof spokenStop === "object" && "idle" in spokenStop
								? `-idle-${++twoRuns}`
								: typeof spokenStop === "object" && "afterHandoff" in spokenStop
									? `-after-handoff-${++twoRuns}`
									: typeof spokenStop === "object"
										? `-${spokenStop.doubt}-${spokenStop.at}${spokenStop.doubt === "freshSpeech" && spokenStop.note ? `-${spokenStop.note}` : ""}`
										: spokenStop
											? `-${spokenStop}`
											: "") +
			(acts ? `-${acts}` : "") +
			(noteCase ? `-${noteCase}` : "") +
			(two || madeUp ? `-${++twoRuns}` : "") +
			(empty ? `-${desktopCase.step[0]}-${desktopCase.sent.length}` : "") +
			// The same import twice would not run the panel again.
			(language === "en-US" ? "" : `-${language}`) +
			(agentJobs && mode === "liveVoice" ? "-jobs" : "") +
			(agentStop && mode === "liveVoice" ? "-refused" : "") +
			(watchIntent ? `-${++twoRuns}` : "") +
			(mode === "lessonSessionPairs" ? `-${typedPair}` : "");
		focused = agent?.space;
		await import(`./mac-assist-preload.ts?${run}`);
		if (
			mode === "voiceDraft" ||
			mode === "shortcut" ||
			((agent ||
				watchIntent ||
				mode.startsWith("lesson") ||
				mode.endsWith("Job")) &&
				acts)
		)
			Object.assign(Reflect.get(globalThis, "macVoice"), { acts: true });
		let fixtureModel = "";
		if (mode === "liveVoice") {
			const voice = Reflect.get(globalThis, "macVoice");
			const connect = voice.connect;
			// Use the Azure offer path, with the replay planner behind the fake peer.
			voice.connect = async (offer: string | null) => {
				if (offer === null && spokenStop === "idle")
					return { ...(await connect(null, fixtureModel)), live: true };
				expect(offer).toBe("offer");
				if (spokenStop !== "idle") await connect(null, fixtureModel);
				return { sdp: "answer" };
			};
		}
		await import(`./mac-assist-ui.ts?${run}`);
		if (mode.startsWith("setup")) {
			if (mode === "setupSignedOut" || mode === "setupCloudUnavailable") {
				await until(() => !element("run").hidden, "setup action");
				expect(element("run").textContent).toBe("Open setup");
				expect(element("prompt").hidden).toBe(true);
				element("run").click();
				expect(openTedix).toHaveBeenCalledWith("setup");
			} else if (mode === "setupNoModel" || mode === "setupOfflineModel") {
				await until(() => !element("settings").hidden, "local model setup");
				expect(element("home").hidden).toBe(true);
				if (mode === "setupNoModel") {
					expect(element("offer").hidden).toBe(false);
					expect(element("offerGo").textContent).toBe("Get Ollama");
				} else {
					expect(element("hint").textContent).toContain(
						"Your local model is offline",
					);
				}
			} else {
				await until(
					() => !element("start").hasAttribute("disabled"),
					"ready composer",
				);
				expect(element("settings").hidden).toBe(true);
				expect(element("prompt").hidden).toBe(false);
				expect(element("info").textContent).toContain(
					mode === "setupCloud" ? "Tedix Cloud" : "your local model",
				);
			}
			expect(calls("connect")).toBe(0);
			expect(calls("save")).toBe(0);
			expect(captureAttempts).toBe(0);
			if (mode === "setupNoModel" || mode === "setupOfflineModel") {
				const target = mode === "setupNoModel" ? "resource" : "model";
				element("save").focus();
				element("save").click();
				await until(
					() =>
						calls("save") === 1 && !element("save").hasAttribute("disabled"),
					"Done rejects missing model setup",
				);
				expect(element("settings").hidden).toBe(false);
				expect(browser.document.activeElement).toBe(element(target));
				expect(element("model-error").textContent).toContain(
					mode === "setupNoModel"
						? "No local vision model is available"
						: "Start your local model",
				);
			}
			return;
		}
		const firstPanel = panel;
		async function reopenEndedPanel() {
			expect(panel).toBe(firstPanel);
			expect(panel.webContents.isDestroyed()).toBe(false);
			// FakeWindow.loadFile records navigation; start the new document as
			// Electron would, keeping the actual main-process handlers and panel.
			rendererEvents.removeAllListeners();
			browser.document.open();
			browser.document.write(page);
			browser.document.close();
			await import(`./mac-assist-ui.ts?second-${run}`);
			await until(
				() => !element("start").hasAttribute("disabled"),
				"same panel ready",
			);
		}
		async function runAgain() {
			const before = inputs.length;
			await reopenEndedPanel();
			expect(element("home").hidden).toBe(false);
			expect(element("transfer").hasAttribute("open")).toBe(false);
			expect(inputs.length).toBe(before);
			activateFixture(process.pid);
			Object.assign(element("prompt"), { value: apple });
			element("prompt").dispatchEvent(new browser.Event("input"));
			element("run").click();
			await until(() => calls("end") === 2, "second task finished");
			expect(panel).toBe(firstPanel);
			expect(inputs.length).toBe(before + 1);
		}
		if (activation) {
			const capture =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLSelectElement>
				>("select#capture")!;
			await until(
				() => calls("windows") > 0 && !capture.disabled,
				"window picker",
			);
			expect(capture.value).toBe("pick");
			element("save").click();
			expect(calls("save")).toBe(0);
			expect(calls("share")).toBe(0);
			expect(
				await ipc("mac-assist:share", { windowId: "", resource: "" }),
			).toBe(false);
			capture.value = "window:31:0";
			capture.dispatchEvent(new browser.Event("change"));
			element("save").click();
			await until(() => element("settings").hidden, "window saved");
			expect(JSON.parse(await readFile(preferences, "utf8")).display).toBe(
				"window",
			);
		}
		await until(
			() => !element("start").hasAttribute("disabled"),
			"panel setup",
		);
		if (sidebar) expect(element("info").textContent).toContain("Fixture");
		if (mode === "noTarget")
			expect(element("info").textContent).not.toContain("Fixture");
		if (routineWindow) {
			expect(element("routineChoice").hidden).toBe(false);
			element("routineWindow").click();
			element("save").click();
			await until(() => calls("save") === 1, "routine preference saved");
			await until(
				() => !element("save").hasAttribute("disabled"),
				"save finished",
			);
			expect(
				JSON.parse(await readFile(preferences, "utf8")).routineWindow,
			).toBe(true);
		}
		expect(element("shortcutNote").hidden).toBe(shortcutAvailable);
		expect(element("stop").title.includes("⌥⇧Space")).toBe(shortcutAvailable);
		if (!sidebar && mode !== "noTarget") activateFixture(process.pid);
		if (mode === "backgroundJob") {
			const capture =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLSelectElement>
				>("select#capture")!;
			const box =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLInputElement>
				>("input#background")!;
			capture.value = "pick";
			capture.dispatchEvent(new browser.Event("change"));
			await until(
				() => calls("windows") > 0 && !capture.disabled,
				"window picker",
			);
			capture.value = "window:31:0";
			capture.dispatchEvent(new browser.Event("change"));
			await until(
				() => !box.parentElement!.hasAttribute("hidden"),
				"background offered",
			);
			await until(
				() => !element("start").hasAttribute("disabled"),
				"window shared",
			);
			box.checked = true;
			box.dispatchEvent(new browser.Event("change"));
			await until(
				() => !element("start").hasAttribute("disabled"),
				"pointer kept in place",
			);
		}
		if (mode === "shortcut") {
			const prompt = browser.document.querySelector("textarea#prompt")!;
			expect(browser.document.activeElement?.id).toBe("prompt");
			// What is shared and that nothing is asked first stay in view.
			expect(element("chip").hidden).toBe(false);
			expect(element("chip-text").textContent).toBe(
				"Screen → local model · Acts without asking",
			);
			expect(element("chip-note").textContent).toContain(
				"Acts without asking.",
			);
			expect(element("status").textContent).toBe("");
			// The window grows with the text, up to its widest; then it wraps.
			let textWidth = 320;
			Object.defineProperty(
				browser.document.querySelector("#measure")!,
				"offsetWidth",
				{
					get: () => textWidth,
				},
			);
			const type = (text: string) => {
				Object.assign(prompt, { value: text });
				prompt.dispatchEvent(new browser.Event("input"));
			};
			type(typedTask);
			expect(panel.getBounds().width).toBe(404);
			textWidth = 900;
			type(`${typedTask} `.repeat(8));
			expect(panel.getBounds().width).toBe(450);
			expect(panel.getBounds().x).toBe(bounds.width / 2 - 225);
			// Editing again and again does not move the middle, whatever the widths.
			for (let edit = 0; edit < 40; edit++) {
				textWidth = 320 + (edit % 7) - (edit % 3) * 2;
				type(typedTask);
				const bar = panel.getBounds();
				expect(Math.abs(bar.x + bar.width / 2 - bounds.width / 2)).toBeLessThan(
					1,
				);
			}
			// A panel the person dragged is centred where they put it.
			panel.setBounds({ ...panel.getBounds(), x: 100 });
			const dragged = 100 + panel.getBounds().width / 2;
			textWidth = 900;
			type(`${typedTask} `.repeat(8));
			expect(panel.getBounds().x).toBe(Math.round(dragged - 225));
			element("details").click();
			expect(element("details").getAttribute("aria-expanded")).toBe("true");
			type(typedTask);
			element("run").click();
			await until(() => calls("end") === 1, "shortcut task finished");
			// The app the person was in gets the keyboard back before any input.
			expect(restored).toEqual([30]);
			expect(inputs).toMatchObject([{ window: 30 }]);
			// The result comes back without taking the keyboard again.
			expect(panel.show).toHaveBeenCalledTimes(1);
			return;
		}
		if (mode === "idleStop") {
			expect(element("home").classList.contains("ready")).toBe(true);
			expect(element("chip").hidden).toBe(false);
			expect(browser.document.activeElement?.id).not.toBe("prompt");
			expect(shortcuts.has("Command+Shift+.")).toBe(false);
			// The click left Tedix in front and nothing runs.
			element("chip-close").click();
			await until(() => panel.webContents.isDestroyed(), "idle Stop closed");
			expect(restored).toEqual([30]);
			expect(calls("share")).toBe(0);
			return;
		}
		if (watchIntent) {
			const {
				words: said,
				source,
				result,
				until: condition,
				decoy,
			} = watchIntent;
			const spoken = source === "spoken";
			const clarification = () =>
				visibleText(element("status"))
					.concat(visibleText(element("caption")))
					.join(" ")
					.includes("I’m not watching yet");
			if (spoken) {
				element("start").click();
				await until(() => processor.onaudioprocess !== null, "speech listener");
				audio();
				await say(started(1));
				await Bun.sleep(40);
				await say(
					words(
						"partial",
						1,
						decoy ? said.slice(0, said.indexOf(",") + 1) : said,
					),
				);
				await Bun.sleep(400);
				expect(element("review").hidden).toBe(true);
				expect(inputs).toHaveLength(0);
				expect(plans).toHaveLength(0);
				await say(words("final", 1, said));
			} else {
				const prompt = Object.assign(element("prompt"), { value: said });
				prompt.dispatchEvent(new browser.Event("input"));
				element("run").click();
			}
			await until(
				() =>
					watchChecks > 0 || looked > 0 || plans.length > 0 || clarification(),
				"watch look, question read or clarification",
			);
			if (result === "clarify") expect(clarification()).toBe(true);
			if (result === "question") expect(looked).toBe(1);
			const waits = !["clarify", "question", "cannot"].includes(
				typeof result === "object" ? "" : result,
			);
			if (result === "cannot") expect(watchChecks).toBe(1);
			if (watchChecks && waits) await Bun.sleep(1100);
			if (result === "cannot")
				await until(() => element("watch").hidden, "blocked watch ended");
			if (decoy) {
				decoyVisible = true;
				await until(() => watchChecks > 1, "partial label checked", 6000);
				await Bun.sleep(300);
				expect(element("watch").hidden).toBe(false);
				expect(element("review").hidden).toBe(true);
				expect(plans).toHaveLength(0);
				expect(inputs).toHaveLength(0);
			}
			const before = {
				watching: !element("watch").hidden,
				plans: plans.length,
				card: !element("review").hidden,
				inputs: inputs.length,
			};
			appeared = true;
			if (result === "cancel" && watchChecks) {
				await until(() => watchChecks > 1, "second look in flight", 6000);
				element("watch").querySelector("button")!.click();
				lateLook.resolve();
			}
			if (watchChecks && waits)
				await until(() => element("watch").hidden, "watch ended", 6000);
			if (typeof result === "object" && watchChecks)
				await until(
					() => !element("review").hidden || inputs.length > 0,
					"watched action",
				);
			const whileCard = !element("review").hidden;
			if (whileCard && !before.card) {
				expect(inputs).toHaveLength(0);
				element("allow").click();
				await until(() => inputs.length === 1, "allowed action");
			}
			await Bun.sleep(1250);
			expect(before).toEqual({
				watching: waits,
				plans: 0,
				card: false,
				inputs: 0,
			});
			expect(element("review").hidden).toBe(true);
			if (condition)
				expect(watchLooks).toEqual(
					Array(watchLooks.length).fill(watchQuestion(condition)),
				);
			if (typeof result === "object") {
				expect(whileCard).toBe(!acts);
				expect(plans[0]?.task).toBe(result.task);
				expect(inputs).toHaveLength(1);
				expect(inputs).toMatchObject([{ action: "click", x: 250 }]);
			} else {
				expect(whileCard).toBe(false);
				expect(inputs).toHaveLength(0);
				expect(plans).toHaveLength(0);
				if (result === "question" || result === "clarify")
					expect(watchChecks).toBe(0);
			}
			if (result === "stop")
				expect(element("status").textContent).toContain("Sharing stopped");
			return;
		}
		if (
			mode !== "voice" &&
			mode !== "liveVoice" &&
			mode !== "voiceDraft" &&
			!mode.startsWith("lesson") &&
			!mode.endsWith("Job") &&
			mode !== "typedCorrection"
		) {
			const schedule = globalThis.setTimeout;
			let expireReview: (() => void) | undefined;
			let expirePause: (() => void) | undefined;
			/** Quiet waits that started on a still screen. */
			let stills = 0;
			replace(globalThis, "setTimeout", (callback: () => void, ms: number) => {
				if (delayed?.change === "lateContent" && freeze && ms === 300) {
					stills++;
				}
				if (freeze && ms === 8000) frameTimer = callback;
				if (ms === 60_000) expirePause = callback;
				if (ms === 30_000 && !element("review").hidden) expireReview = callback;
				return schedule(callback, ms);
			});
			if (agent) {
				// Nightly and Local Build skip cards for the person's own requests.
				// A program's request gets the ones the panel promises.
				expect(element("scopeName").textContent).toContain(
					"Steps that send, delete or replace still ask.",
				);
				if (agent.window) element("automatic").click();
				element("run").click();
				const cards: string[] = [];
				const card = () =>
					until(
						() => !element("review").hidden || calls("end") > 0,
						"card or end",
					);
				for (await card(); !element("review").hidden; await card()) {
					const whole = !element("task").hidden;
					// The click before Return is routine. Return is the sensitive step.
					const sensitive = !whole && inputs.length === 1;
					cards.push(whole ? "task" : "once");
					if (sensitive) {
						// Waiting for the person: Return has not been sent.
						expect(inputs.map(({ action }) => action)).toEqual(["click"]);
						if (agent.answer === "deny") element("deny").click();
						else if (agent.answer === "expire") expireReview!();
						else if (agent.answer === "stop") element("stop").click();
						else element("allow").click();
					} else element(whole ? "task" : "allow").click();
					await until(
						() => element("review").hidden || calls("end") > 0,
						"card answered",
					);
				}
				const sent = inputs.map(({ action, text }) => text || action);
				const key = focused ? "space" : "enter";
				if (focused?.role === "AXTextField") {
					// Typing a space into a field stays inside the task, also when
					// the step is planned again.
					expect(cards).toEqual(["task"]);
					expect(sent).toEqual(["click", "space", "click"]);
				} else if (agent.answer === "allow") {
					expect(cards).toEqual(
						agent.window ? ["once", "once"] : ["task", "once", "once"],
					);
					expect(sent).toEqual(["click", key, "click"]);
				} else {
					expect(cards).toEqual(["task", "once"]);
					await Bun.sleep(20);
					expect(sent.length).toBe(1);
					expect(inputs.map(({ action }) => action)).toEqual(["click"]);
				}
				expect(log.mock.calls.flat().join("\n")).not.toContain("would ask");
				await until(() => calls("end") === 1, "task ended");
				element("stop").click();
				await until(() => agentFinished.mock.calls.length > 0, "told");
				const [told] = agentFinished.mock.calls[0]!;
				expect(told.startsWith("done:")).toBe(agent.answer === "allow");
				return;
			}
			const prompt = browser.document.querySelector(
				"textarea#prompt, input#prompt",
			)!;
			prompt.dispatchEvent(
				new browser.PointerEvent("pointerdown", { button: 0 }),
			);
			expect(calls("focus-prompt")).toBe(0);
			await ipc("mac-assist:focus-prompt");
			expect(panel.show).toHaveBeenCalledTimes(1);
			expect(panel.webContents.focus).toHaveBeenCalledTimes(1);
			const pressReturn = (keys: object = {}) =>
				prompt.dispatchEvent(
					new browser.KeyboardEvent("keydown", {
						key: "Enter",
						bubbles: true,
						cancelable: true,
						...keys,
					}),
				);
			if (mode === "stop") pressReturn(); // The field is still empty.
			Object.assign(prompt, { value: typedTask });
			prompt.dispatchEvent(new browser.Event("input"));
			if (mode === "overlayMouse") {
				FakeWindow.made.length = 0;
				// The overlay's panels. One that takes the mouse has Draw on.
				const overlays = () =>
					FakeWindow.made.filter(
						(w) =>
							!w.isDestroyed() && w.webContents.getURL().startsWith("data:"),
					);
				const takingMouse = () => overlays().filter((w) => w.takesMouse).length;
				const guide = (text: string) =>
					until(
						() =>
							!element("lesson").hidden &&
							element("guide").textContent === text,
						text,
					);
				if (windowLesson) {
					frontWindow = 31;
					activateFixture(42);
				}
				Object.assign(element("teach"), { checked: true });
				element("run").click();
				if (windowLesson) {
					await guide("Click step 1");
					const first = overlays()[0]!;
					await until(
						() => first.markup.includes("left:420px;top:342px"),
						"initial callout placed",
					);
					await Bun.sleep(350);
					expect(plans).toHaveLength(1);
					expect(overlays()).toEqual([first]);
					for (const [step, rect, displayBounds, mark] of [
						[2, "83,37,800,600", bounds, "left:503px;top:379px"],
						[3, "-1193,-143,701,533", otherDisplay, "left:618px;top:359px"],
					] as const) {
						const old = overlays()[0]!;
						element("draw").click();
						await until(() => old.takesMouse, "drawing on before moving");
						sharedWindowRect = rect;
						await until(() => old.isDestroyed(), "old marker and Draw retired");
						await guide(`Click step ${step}`);
						await until(
							() => overlays()[0]?.markup.includes(mark) === true,
							"new callout placed",
						);
						expect(overlays()).toHaveLength(1);
						expect(overlays()[0]!.getBounds()).toEqual(displayBounds);
						expect(takingMouse()).toBe(0);
						expect(inputs).toHaveLength(0);
					}
					element("draw").click();
					await until(() => takingMouse() === 1, "drawing on the new display");
					element("stop").click();
					await until(() => overlays().length === 0, "overlays gone at Stop");
					expect(inputs).toHaveLength(0);
					return;
				}
				for (const text of ["Click step 1", "Click step 2"]) {
					await guide(text);
					expect(overlays()).toHaveLength(1);
					expect(takingMouse()).toBe(0);
					element("draw").click();
					await until(() => takingMouse() === 1, "drawing on");
					element("draw").click();
					await until(() => takingMouse() === 0, "drawing off", 200);
					element("draw").click();
					await until(() => takingMouse() === 1, "drawing on again");
					element("next").click();
					// Release the mouse before waiting for a fresh frame to advance.
					await until(() => takingMouse() === 0, "drawing off at Next", 200);
					await until(() => !overlays().length, `${text} cleared`);
				}
				await until(() => calls("end") === 1, "lesson ended");
				expect(overlays()).toEqual([]);
				expect(inputs).toHaveLength(0);
				return;
			}
			if (mode === "stop") {
				// A new line, and a confirmed Japanese, Chinese or Korean word.
				expect(pressReturn({ shiftKey: true })).toBe(true);
				expect(pressReturn({ isComposing: true })).toBe(true);
				expect(calls("share")).toBe(0);
				expect(pressReturn()).toBe(false);
				pressReturn(); // The task runs by now.
				await until(() => calls("share") === 1, "task started once");
			} else element("run").click();
			if (madeUp) {
				const card = () =>
					until(
						() => !element("review").hidden || calls("end") > 0,
						"card or end",
						6000,
					);
				for (await card(); !element("review").hidden; await card()) {
					const whole = !element("task").hidden;
					if (!whole && inputs.length === 1) madeUp.waiting?.();
					madeUp.cards.push(whole ? "task" : "once");
					element(whole ? "task" : "allow").click();
					await until(
						() => element("review").hidden || calls("end") > 0,
						"card answered",
					);
				}
				return;
			}
			if (mode === "noScreenRecording") {
				await until(
					() => !element("screen-setup").hidden,
					"the way to the permission step",
				);
				expect(calls("share")).toBe(0);
				expect(prompt).toMatchObject({ value: typedTask, disabled: false });
				expect(element("status").textContent).toContain("Screen Recording");
				element("screen-setup").click();
				await until(() => calls("tour") === 1, "tour asked for");
				expect(ipc).toHaveBeenCalledWith("mac-assist:tour", typedTask);
				return;
			}
			if (inspectionFailure) {
				await until(() => calls("end") === 1, "inspection stopped the task");
				expect(element("status").textContent).toBe(
					{
						lateScreenAlert:
							"Respond to the macOS screen access prompt. If you allow access, run the task again.",
						screenRecordingRefused:
							"Screen Recording is not allowed in System Settings.",
						changedTarget: "The target changed or is protected.",
					}[inspectionFailure],
				);
				expect(calls("waitForScreenAlert")).toBe(1);
				expect(calls("share")).toBe(1);
				expect(plans).toHaveLength(1);
				expect(element("review").hidden).toBe(true);
				expect(inputs).toHaveLength(0);
				return;
			}
			if (empty) {
				await until(() => calls("timing") === 1, "task from the desktop");
				expect(inputs.map((i) => i.text)).toEqual(desktopCase.sent);
				expect(element("review").hidden).toBe(true);
				expect(element("resume").hidden).toBe(true);
				return;
			}
			if (launchTest) {
				await until(() => calls("timing") === 1, "named launch and save");
				expect(plans[0]?.task).toBe(typedTask);
				expect(inputs.map((i) => i.text)).toEqual(["Sketch Pad", "cmd+s"]);
				expect(element("review").hidden).toBe(true);
				return;
			}
			if (two) {
				const cards: string[] = [];
				if (two.cards) {
					const waits = () => !element("review").hidden;
					while (calls("timing") === 0) {
						await until(
							() =>
								waits() ||
								calls("timing") > 0 ||
								/Stopping here|I am stuck|Not typed|done:/.test(
									element("status").textContent ?? "",
								),
							"card or end",
							4000,
						);
						if (!waits()) break;
						cards.push(element("review").textContent ?? "");
						element(element("task").hidden ? "allow" : "task").click();
						await until(() => !waits(), "card answered", 4000);
					}
				}
				for (let shown = 0; shown < (two.shows ?? 0); shown++) {
					await until(() => !element("lesson").hidden, "step shown", 6000);
					element("next").click();
				}
				// A pointer move asks for Continue too, once the task switched windows.
				if (two.takeover) {
					await until(() => !element("continue").hidden, "taken over", 6000);
					element("continue").click();
				}
				if (two.afterPause) {
					await until(() => !element("continue").hidden, "typing paused", 6000);
					if (two.afterPause === "continue") element("continue").click();
					else {
						const field = element("correction") as InstanceType<
							typeof browser.HTMLInputElement
						>;
						element("revise").click();
						await until(() => !field.hidden, "typed words open");
						field.value = "Now finish the note.";
						for (const type of ["keydown", "keyup"])
							field.dispatchEvent(
								new browser.KeyboardEvent(type, {
									key: "Enter",
									bubbles: true,
								}),
							);
					}
				}
				if (two.takeover)
					await until(
						() =>
							/Stopping here|I am stuck|Not typed|done:/.test(
								element("status").textContent ?? "",
							),
						"task ended after the takeover",
						6000,
					);
				else if (two.afterPause)
					await until(() => two!.bodies!.length > 2, "planned again", 6000);
				else
					await until(
						() => calls("timing") === 1,
						"two-window task ended",
						6000,
					);
				if (two.afterPause)
					await until(() => calls("end") > 0, "paused task ended", 6000);
				return {
					sent: inputs.map(({ action, text }) => text || action),
					pictured,
					pasted,
					cards,
					status: element("status").textContent,
					steps: listed(),
				};
			}
			if (mode === "crossAppCopy") {
				// Switching apps and recovering from a refused key takes longer.
				await until(
					() => calls("timing") === 1,
					"cross-app copy completed",
					4500,
				);
				const copyReceipts = plans
					.flatMap(({ steps }) => steps)
					.filter((step) =>
						step.includes("Command-C was sent in the previous app"),
					);
				expect(copyReceipts.length).toBeGreaterThan(0);
				expect(copyReceipts[0]).toContain(
					"Do not type a space after a pasted value.",
				);
				expect(inputs).toMatchObject([
					{ action: "press", text: "cmd+c", window: 30 },
					{ action: "open_app", text: "TextEdit" },
					{ action: "press", text: "cmd+down", window: 32 },
					{ action: "press", text: "cmd+v", window: 32 },
					{ action: "open_app", text: "Safari" },
					{ action: "press", text: "cmd+c" },
					{ action: "open_app", text: "TextEdit" },
					{ action: "type", text: " ", window: 32 },
					{ action: "press", text: "cmd+v", window: 32 },
				]);
				expect(destination).toBe("Ada Paris");
				expect(keyboardHandoffs).toEqual([["32", "43", "0,0,800,600"]]);
				expect(element("review").hidden).toBe(true);
				return;
			}
			if (mode === "wordEffect") {
				if (routineWindow !== "editor") {
					await until(() => !element("review").hidden, "word ready for review");
					element("allow").click();
				}
				await until(() => calls("timing") === 1, "word effect timing");
				expect(inputs).toMatchObject([{ action: "type", text: "hi" }]);
				expect(plans).toHaveLength(1);
				const report = log.mock.calls
					.flat()
					.find((line) => line.startsWith("Control Mac turn timing: "))!;
				expect(report).toContain('"firstEffectMissing":null');
				expect(report).toMatch(/"firstEffectMs":\d+/);
				expect(report).not.toContain('"hi"');
				return;
			}
			if (mode === "note") {
				if (noteCase === "takeoverContinue") {
					await until(
						() => !element("continue").hidden,
						"note paused for input",
					);
					element("continue").click();
					await until(() => plans.length === 2, "next step after Continue");
					// The click went out before the pause: the plan is told, once.
					expect(plans[1]?.steps.join("\n")).toContain("It is empty now.");
					element("stop").click();
					await until(() => calls("timing") === 1, "continued note stopped");
					expect(
						inputs.filter(({ action }) => action === "click"),
					).toHaveLength(1);
					return;
				}
				if (noteCase === "takeover") {
					await until(
						() => !element("continue").hidden,
						"note paused for input",
					);
					expect(element("label").textContent).toBe(
						"Paused · Input or target changed. Select Continue.",
					);
					element("stop").click();
					await until(() => calls("timing") === 1, "paused note cancelled");
					expect(listed()).toEqual([
						"What Control Mac did",
						typedTask,
						"Clicked in Fixture",
						expect.stringMatching(/^Time: /),
						"Stopped: You pressed Stop.",
						"Last step that worked: Clicked in Fixture",
					]);
					expect(inputs).toHaveLength(1);
					expect(plans).toHaveLength(1);
					return;
				}
				if (noteCase === "windowChanged") {
					await until(() => calls("timing") === 1, "window change shown");
					expect(element("status").textContent).toContain(
						"The window changed. Check whether the action went through before trying again.",
					);
					expect(inputs.map(({ action }) => action)).toEqual(["click", "type"]);
					expect(noteEdits).toEqual([]);
					return;
				}
				await until(() => calls("timing") === 1, "four note steps");
				expect(inputs).toHaveLength(4);
				expect(noteEdits).toEqual(["Draft", "Hello"]);
				await until(() => calls("end") === 1, "step list shown");
				// A click that changed nothing in the picture says so.
				const clicked = expect.stringMatching(
					/^Clicked in Fixture( \(no visible change\))?$/,
				);
				expect(listed()).toEqual([
					"What Control Mac did",
					"Update the title and body of the current note to Draft and [private].",
					clicked,
					"Typed “Draft” in Fixture",
					clicked,
					"Typed private text in Fixture",
					expect.stringMatching(/^Time: /),
					expect.stringMatching(/^Result: /),
				]);
				expect(await ipc("mac-assist:options")).toMatchObject({
					report: { done: true },
					recap: expect.not.stringContaining("Hello"),
				});
				// Without the native receipt, the planner proposes completion
				// and the running context checks that proposal in a second call.
				expect(plans).toHaveLength(noteCase === "unverified" ? 4 : 2);
				const report = log.mock.calls
					.flat()
					.find((line) => line.startsWith("Control Mac turn timing: "));
				expect(report).toContain('"result":"reportedDone"');
				if (process.env.TEDIX_NOTE_TIMINGS) {
					console.log(report);
					for (const line of log.mock.calls.flat())
						if (line.startsWith("Control Mac dispatch timing: "))
							console.log(line);
				}
				return;
			}
			if (
				mode === "screenAlert" ||
				mode === "noScreenAlert" ||
				mode === "captureRetry"
			) {
				await until(() => calls("waitForScreenAlert") === 1, "screen prompt");
				if (mode === "captureRetry") {
					// No capture yet: the task waits for the alert as before.
					expect(calls("connect")).toBe(0);
					alert.resolve("dismissed");
				}
				// The first picture and plan do not wait for the alert watch.
				await until(() => !element("review").hidden, "ready for review");
				element("allow").click();
				if (mode !== "captureRetry") {
					// No input goes out before the watch has answered.
					await Bun.sleep(150);
					expect(inputs).toHaveLength(0);
					expect(calls("end")).toBe(0);
					expect(plans).toHaveLength(1);
					alert.resolve(mode === "screenAlert" ? "dismissed" : "none");
				}
				if (mode === "screenAlert") {
					// Planned while the alert could be up: dropped, planned again.
					await until(() => plans.length === 2, "planned again");
					expect(inputs).toHaveLength(0);
					await until(() => !element("review").hidden, "second review");
					element("allow").click();
				}
				await until(() => calls("end") === 1, "same task finished");
				expect(calls("share")).toBe(1);
				expect(captureAttempts).toBe(mode === "captureRetry" ? 2 : 1);
				expect(inputs).toHaveLength(1);
				return;
			}
			if (delayed) {
				await until(() => plans.length === 1, "inference in flight");
				expect([frontPid, frontWindow]).toEqual([42, 31]);
				expect(expireReview).toBeUndefined();
				if (delayed.change === "lateContent") {
					// A still screen. The control is replaced after one quiet wait
					// has ended, while dispatch is still watching.
					await Bun.sleep(100);
					freeze = true;
					oldPlan.resolve();
					await until(
						() => stills === 2 || inputs.length > 0,
						"second quiet wait",
					);
					expect(inputs).toHaveLength(0);
					replaced = true;
					freeze = false;
					presentFrame();
					freeze = true;
					await until(() => calls("drop") === 1, "replaced control dropped");
					expect(inputs).toHaveLength(0);
					return;
				}
				if (delayed.change === "noFocus") fixtureFocus = "-";
				freeze = delayed.change === "noFrame" || delayed.change === "stopFrame";
				if (delayed.change === "focus") fixtureFocus = "field-b";
				if (delayed.change === "content") shade = 32;
				if (delayed.change === "noise") shade = 161;
				if (delayed.change === "stop") element("stop").click();
				if (delayed.change === "pauseTimeout") {
					inputMonitor.write("input\n");
					await until(
						() => !element("continue").hidden,
						"paused before expiry",
					);
					expirePause!();
					oldPlan.resolve();
					await until(() => calls("end") === 1, "long pause ended task");
					expect(inputs).toHaveLength(0);
					expect(element("status").textContent).toContain("Pause timed out");
					return;
				}
				if (["move", "takeover", "changedTarget"].includes(delayed.change)) {
					inputMonitor.write("move\n");
					expect(plans[0]?.signal?.aborted).toBe(true);
					oldPlan.resolve();
					if (delayed.change === "takeover")
						inputMonitor.write("input\nmove\n");
					if (delayed.change === "changedTarget") fixtureFocus = "field-b";
					if (delayed.change !== "move") {
						await until(() => !element("continue").hidden, "manual Continue");
						await Bun.sleep(700);
						expect(plans).toHaveLength(1);
						expect(inputs).toHaveLength(0);
						element("continue").click();
					}
					await until(() => calls("end") === 1, "resumed task finished");
					expect(plans.length).toBeGreaterThan(1);
					expect(inputs).toHaveLength(1);
					return;
				}
				oldPlan.resolve();
				if (freeze) {
					await until(() => !!frameTimer, "post-plan frame wait");
					if (delayed.change === "stopFrame") element("stop").click();
					else frameTimer!();
					await until(() => calls("drop") === 1, "pending ticket dropped");
					if (delayed.change === "stopFrame") {
						await until(() => calls("end") === 1, "Stop ended sharing");
						expect(element("status").textContent).toContain("Microphone off");
					}
				}
				if (delayed.change === "stopFrame") await Bun.sleep(20);
				else if (delayed.change === "stop") {
					await until(() => !!plans[0]?.signal?.aborted, "planner aborted");
					await Bun.sleep(20);
				} else
					await until(
						() => !!expireReview || calls("end") > 0,
						"review or refusal",
					);
				expect(inputs).toHaveLength(0);
				expect(calls("approve")).toBe(0);
				// Changed content or a moved cursor is planned again from the new
				// picture, and only that plan is reviewed. Lost focus ends the task.
				expect(!!expireReview).toBe(
					["same", "noise", "content", "focus", "neverFocus"].includes(
						delayed.change,
					),
				);
				expect(plans).toHaveLength(
					delayed.change === "content" || delayed.change === "focus" ? 2 : 1,
				);
				if (delayed.change === "content") expect(calls("drop")).toBe(1);
				if (delayed.change === "stop" && acts) await runAgain();
				return;
			}
			if (mode === "stopActivation") {
				await until(() => !!heldActivation, "native activation started");
				const pending = readActivation();
				element("stop").click();
				expect(pending.signal.aborted).toBe(true);
				pending.finish();
				await Bun.sleep(0);
				expect(calls("planStep")).toBe(0);
				expect(calls("approve")).toBe(0);
				expect(calls("end")).toBe(1);
				expect(inputs).toHaveLength(0);
				expect(panel.webContents.isDestroyed()).toBe(false);
				return;
			}
			if (readOnly) {
				await until(() => calls("end") === 1, "read-only answer");
				expect(element("status").textContent).toContain(visibleAnswer);
				expect(ipc.mock.calls).toContainEqual([
					"mac-assist:share",
					expect.objectContaining({ windowId: "window:31:0" }),
				]);
				expect(frontWindow).toBe(30);
				expect(calls("look")).toBe(1);
				expect(calls("planStep")).toBe(0);
				expect(calls("approve")).toBe(0);
				expect(inputs).toHaveLength(0);
				return;
			}
			if (
				mode === "obscured" ||
				mode === "questionAction" ||
				mode === "ambiguous" ||
				mode === "noTarget"
			) {
				await until(() => calls("end") === 1, "wrong window refusal");
				expect(plans).toHaveLength(
					mode === "ambiguous" || mode === "questionAction" ? 1 : 0,
				);
				expect(calls("look")).toBe(mode === "questionAction" ? 1 : 0);
				expect(calls("planStep")).toBe(mode === "ambiguous" ? 1 : 0);
				expect(
					log.mock.calls
						.flat()
						.some((x) => x.includes('"result":"wrongWindow"')),
				).toBe(activation === "obscured");
				expect(calls("approve")).toBe(0);
				expect(inputs).toHaveLength(0);
				expect(element("status").textContent).toContain(
					mode === "noTarget" ? "Review request" : "front",
				);
				expect(element("resume").hidden).toBe(mode === "ambiguous");
				if (mode !== "ambiguous") {
					const shares = calls("share");
					if (mode !== "noTarget") activateFixture(42);
					const original = panel;
					element("resume").click();
					await until(() => panel !== original, "fresh request panel");
					expect(await ipc("mac-assist:options")).toMatchObject({
						retryText: typedTask,
						pickWindow: activation === "obscured",
					});
					expect(calls("share")).toBe(shares);
					expect(calls("planStep")).toBe(0);
				}
				if (mode === "noTarget") {
					activation = "panel";
					rendererEvents.removeAllListeners();
					browser.document.open();
					browser.document.write(page);
					browser.document.close();
					await import(`./mac-assist-ui.ts?retry-${run}`);
					await until(
						() => !element("customize").hasAttribute("disabled"),
						"draft settings available",
					);
					expect(element("prompt")).toHaveProperty("value", typedTask);
					element("customize").click();
					const capture =
						browser.document.querySelector<
							InstanceType<typeof browser.HTMLSelectElement>
						>("select#capture")!;
					capture.value = "pick";
					capture.dispatchEvent(new browser.Event("change"));
					await until(() => !capture.disabled, "retry window list");
					capture.value = "window:31:0";
					capture.dispatchEvent(new browser.Event("change"));
					element("save").click();
					await until(() => element("settings").hidden, "retry window saved");
					expect(frontPid).toBe(process.pid);
					element("run").click();
					await until(() => !element("review").hidden, "retry reaches review");
					expect(plans.map(({ task }) => task)).toEqual([typedTask]);
					expect([frontPid, frontWindow]).toEqual([42, 31]);
					expect(inputs).toHaveLength(0);
					element("deny").click();
					await until(() => calls("end") === 2, "retry ended");
				}
				return;
			}
			if (acts) {
				// No card: the step goes on, and the log says what a card would
				// have asked. What the Mac protects still ends the task.
				await until(() => calls("end") === 1, "task without a card ended");
				expect(element("review").hidden).toBe(true);
				expect(inputs).toHaveLength(acts === "runs" ? 1 : 0);
				if (coveredClick) {
					expect(inputs).toMatchObject([{ x: 500 }]);
					expect(element("status").textContent).toContain(
						"The apple is selected.",
					);
				}
				const lines = log.mock.calls.flat();
				if (acts === "runs")
					expect(lines).toContain(
						"Control Mac step would ask: click unnamed-control",
					);
				else {
					expect(element("status").textContent).toContain("protected");
					// The status is content, so the log names the gate with a code.
					await until(() => calls("timing") === 1, "refused timing");
					const line = String(
						log.mock.calls
							.flat()
							.find((line) => line.startsWith("Control Mac turn timing: ")),
					);
					expect(JSON.parse(line.slice(line.indexOf("{")))).toMatchObject({
						result: "other",
						firstPlanMs: expect.any(Number),
						firstSentMs: null,
						discardedPlans: 0,
						noInputReason: "targetUnavailable",
						captureAgeMs: expect.any(Number),
					});
					expect(line).not.toContain("protected");
					expect(line).not.toContain(apple);
				}
				if (acts === "runs") await runAgain();
				return;
			}
			if (mode === "keptApproval") {
				const cards: string[] = [];
				while (true) {
					await until(
						() => !element("review").hidden || calls("end") > 0,
						"card or end",
					);
					if (element("review").hidden) break;
					const whole = !element("task").hidden;
					cards.push(whole ? "task" : "once");
					// Submitted twice: one approval goes out.
					element(whole ? "task" : "allow").click();
					element(whole ? "task" : "allow").click();
					await until(() => element("review").hidden, "card answered");
				}
				// Return asks again once its control was replaced. The routine
				// click after it belongs to the approved task.
				expect(cards).toEqual(["task", "once", "once"]);
				expect(inputs.map(({ action, text }) => text || action)).toEqual([
					"click",
					"enter",
					"click",
				]);
				expect(element("status").textContent).toContain(
					"The apple is selected.",
				);
				return;
			}
			await until(() => !!expireReview, "typed action awaiting review");
			if (mode === "coveredClick") {
				expect(plans).toHaveLength(2);
				expect(panel.getBounds().height).toBe(290);
				expect(toolbarCovers(500, 75)).toBe(false);
				expect(inputs).toHaveLength(0);
				look();
				element("allow").click();
				await until(() => calls("end") === 1, "covered click completed");
				look();
				expect(inputs).toMatchObject([{ x: 500 }]);
				expect(element("status").textContent).toContain(
					"The apple is selected.",
				);
				// The finished typed request is offered to run again.
				expect(await ipc("mac-assist:options")).toMatchObject({
					recent: [typedTask],
				});
				// Run again starts a new task that asks for approval like any other.
				rendererEvents.removeAllListeners();
				browser.document.open();
				browser.document.write(page);
				browser.document.close();
				await import(`./mac-assist-ui.ts?again-${run}`);
				const again = () =>
					browser.document.querySelector<
						InstanceType<typeof browser.HTMLButtonElement>
					>("#recent li button:last-child");
				await until(() => again()?.disabled === false, "recent request listed");
				const planned = plans.length;
				again()!.click();
				await until(() => !element("review").hidden, "run again asks first");
				expect(plans[planned]?.task).toBe(typedTask);
				expect(calls("approve")).toBe(1);
				look();
				element("deny").click();
				await until(() => calls("end") === 2, "second run ended");
				look();
				return;
			}
			if (mode === "panel") {
				expect(inputs).toHaveLength(0);
				activateFixture(process.pid);
				// The page cannot send a step that is waiting for its card.
				const planned = ipc.mock.calls.findLastIndex(
					([channel]) => channel === "mac-assist:planStep",
				);
				const { request } = (await ipc.mock.results[planned]!.value) as {
					request: { ticket: string };
				};
				expect(
					await ipc("mac-assist:approve", {
						ticket: request.ticket,
						decision: "automatic",
					}),
				).toMatchObject({ outcome: "No matching request." });
				expect(inputs).toHaveLength(0);
				element("allow").click();
				await until(() => calls("end") === 1, "approved selected window");
				await until(() => calls("timing") === 1, "approved timing");
				expect(restored).toEqual([31]);
				expect(inputs).toMatchObject([{ window: 31 }]);
				expect(calls("approve")).toBe(2);
				return;
			}
			await ipc("mac-assist:focus-prompt");
			expect(panel.show).toHaveBeenCalledTimes(1);

			look();
			if (mode === "stop") element("stop").click();
			else expireReview!();
			await until(() => calls("end") === 1, "typed task ended");
			await until(() => calls("timing") === 1, "typed task timing");
			const timing = log.mock.calls
				.flat()
				.find((line) => line.startsWith("Control Mac turn timing: "));
			expect(timing).toContain(
				mode === "stop" ? '"result":"stopped"' : '"result":"reviewExpired"',
			);
			expect(timing).toContain('"screenSetup"');
			expect(timing).toContain('"review"');
			expect(timing).toContain(
				mode === "stop"
					? '"noInputReason":"actionPlanned"'
					: '"noInputReason":"reviewExpired"',
			);
			expect(timing).not.toContain(apple);
			look();
			expect(element("status").textContent).toContain(
				language === "de-DE"
					? "Mikrofon aus"
					: mode === "stop"
						? "Microphone off"
						: "within 30 seconds. Run the task again",
			);
			element("allow").click();
			expect(calls("approve")).toBe(0);
			expect(inputs).toHaveLength(0);
			expect(
				log.mock.calls
					.flat()
					.filter((line) => line.startsWith("Control Mac ended:")),
			).toEqual([
				mode === "stop"
					? "Control Mac ended: stopped"
					: "Control Mac ended: approval timed out",
			]);
			expect(log.mock.calls.flat().join("\n")).not.toContain(apple);
			return;
		}
		if (mode === "liveVoice") {
			const picker =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLSelectElement>
				>("#model")!;
			fixtureModel = picker.value;
			if (spokenStop !== "idle") picker.value = "";
			Object.assign(element("resource"), { value: "fixture" });
		}
		if (mode.startsWith("lessonSession")) {
			// A typed request, with no voice: its session ends by itself.
			const posted = (agentJobs = []) as string[];
			const field =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLInputElement>
				>("#correction")!;
			const typed = async (text: string) => {
				element("revise").click();
				await until(() => !field.hidden, "correction opens");
				field.value = text;
				for (const type of ["keydown", "keyup"])
					field.dispatchEvent(
						new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
					);
				await until(() => field.hidden, "correction sent");
				// The box is free again once the keyboard went back.
				await Bun.sleep(50);
			};
			const run = (text: string) => {
				Object.assign(element("prompt"), { value: text });
				element("prompt").dispatchEvent(new browser.Event("input"));
				element("run").click();
			};
			const watchWords = "When the pear appears, click the pear";
			if (mode === "lessonSessionHeld") {
				slowCapture = 1500;
				run("Click the pear");
				await until(() => slowCapture === 0, "first capture in flight");
				await typed("Ask Codex to delete the apple file");
				await until(
					() => element("caption").textContent === heldText,
					"held",
					6000,
				);
				await Bun.sleep(1900);
				expect(element("label").textContent).toBe("Sharing · Cancel first");
				expect(plans).toHaveLength(0);
				expect(posted).toEqual([]);
				expect(inputs).toHaveLength(0);
				expect(calls("approve")).toBe(0);
				expect(calls("end")).toBe(0);
				// Their own way out ends it, and nothing follows.
				await typed("never mind");
				await until(() => calls("end") === 1, "session ended", 6000);
				await Bun.sleep(400);
				expect(plans).toHaveLength(0);
				expect(posted).toEqual([]);
				expect(inputs).toHaveLength(0);
				return;
			}
			if (mode.startsWith("lessonSessionStop")) {
				const server = jobServer!;
				// The stop is answered by the real handoff, not counted.
				agentJobs = undefined;
				const title = "tidy the folder";
				const other = "file the receipts";
				for (const [who, job] of [
					["Codex", title],
					["Claude Code", other],
				] as const)
					await server.handoff!.start({ do: "start", who, job });
				const again = `${title} (2)`;
				// Two Codex jobs of the same words, the second one the newest.
				const twins =
					/Retry(Mixed|Overtaken|Dismissed)$/.test(mode) ||
					mode === "lessonSessionStopHandoffOlder" ||
					mode.startsWith("lessonSessionStopDismissed");
				if (twins)
					await server.handoff!.start({
						do: "start",
						who: "Codex",
						job: title,
					});
				const release = server.hold(title);
				const releaseAgain = twins ? server.hold(again) : undefined;
				const held = (holdLesson = Promise.withResolvers<void>());
				run(apple);
				await until(() => plans.length === 1, "typed request planned");
				await typed("Stop Codex");
				await Bun.sleep(300);
				await until(() => server.asked.length === (twins ? 2 : 1), "stop sent");
				const goOn = () => {
					holdLesson = undefined;
					held.resolve();
				};
				const finished = async () => {
					if (!acts) {
						await until(() => !element("review").hidden, "card", 6000);
						element("allow").click();
					}
					await until(() => calls("end") === 1, "session ended", 6000);
				};
				/** A newer request takes the task's place and waits for its plan. */
				const replacing = async () => {
					const second = Promise.withResolvers<void>();
					holdLesson = second;
					held.resolve();
					await typed("Choose the pear");
					await until(
						() => plans.some(({ task }) => task === "Choose the pear"),
						"newer request planned",
						6000,
					);
					return () => {
						holdLesson = undefined;
						second.resolve();
					};
				};
				/** What the task's own page shows of the stop. */
				const noted = () =>
					element("stop-note").hidden
						? ""
						: element("stop-note").querySelector("span")!.textContent;
				const failed = [
					`Codex may not have been stopped: ${title}\nTedix did not do that: No.`,
				];
				/** What the ended panel is given to show. */
				const owed = async () => {
					const said: string[] = [];
					for (let next = 0; ; next++) {
						const answer = (await ipc("mac-assist:unstopped", next)) as
							| NumberedStops
							| null
							| undefined;
						if (answer === null) return said;
						said.push(...(answer?.failed.map(({ text }) => text) ?? []));
					}
				};
				/** The typed session's result opens a fresh page: this is that page. */
				const endedPage = async () => {
					await until(() => panel.loads === 2, "fresh page", 6000);
					rendererEvents.removeAllListeners();
					const next = new Window({
						settings: { disableJavaScriptEvaluation: true },
					});
					next.document.write(
						await readFile(
							new URL("../mac-assist.html", import.meta.url),
							"utf8",
						),
					);
					for (const key of ["document", "navigator", "location"] as const)
						Object.defineProperty(globalThis, key, {
							configurable: true,
							value: next[key],
						});
					Object.defineProperty(globalThis, "window", {
						configurable: true,
						value: next,
					});
					Object.defineProperty(globalThis, "Option", {
						configurable: true,
						value: function (text: string, value: string) {
							const option = next.document.createElement("option");
							option.text = text;
							option.value = value;
							return option;
						},
					});
					// A new import key: the same one would not run the page again.
					const page = `ended-${++twoRuns}`;
					await import(`./mac-assist-preload.ts?${page}`);
					await import(`./mac-assist-ui.ts?${page}`);
					const part = (id: string) =>
						next.document.querySelector<InstanceType<typeof next.HTMLElement>>(
							`#${id}`,
						)!;
					await until(() => !part("last-result").hidden, "ended panel", 6000);
					await Bun.sleep(100);
					return {
						part,
						note: () =>
							part("stop-note").hidden
								? ""
								: part("stop-note").querySelector("span")!.textContent,
						close: () => next.close(),
					};
				};
				/** Checks what the ended panel shows of the stop. */
				const ends = async (shown: string[]) => {
					await until(() => calls("end") === 1, "session ended", 6000);
					expect(await owed()).toEqual(shown);
					const page = await endedPage();
					expect(page.note()).toBe(shown.join("\n"));
					await page.close();
				};
				/** Types a command and waits for what the warning then says. */
				const warns = async (command: string, lines: string[]) => {
					await typed(command);
					await until(
						() => noted() === lines.join("\n"),
						`${command}: ${lines.join(" + ") || "no warning"}`,
						2000,
					);
					// A hidden line is still counted where it is dismissed.
					if (lines.length)
						expect(
							element("stop-note").querySelector("button")!.textContent,
						).toBe(
							lines.length > 1 ? `Dismiss all ${lines.length}` : "Dismiss",
						);
				};
				/** The next answer Tedix gives to a stop of this job. */
				const next = (id: string, refused: boolean) => server.hold(id)(refused);
				if (mode === "lessonSessionStopRetry") {
					release(true);
					await until(() => noted() === failed[0], "told at once");
					next(title, false);
					await warns("Stop Codex", []);
					goOn();
					await finished();
					expect(inputs).toHaveLength(1);
					await ends([]);
				} else if (mode === "lessonSessionStopRetryMixed") {
					const codex = failed[0]!;
					const claude = `Claude Code may not have been stopped: ${other}\nTedix did not do that: No.`;
					// A watch keeps the session open through the commands below.
					await typed(watchWords);
					release(true);
					releaseAgain!(true);
					await until(() => noted() === `${codex}\n${codex}`, "two jobs");
					next(title, false);
					next(again, true);
					await warns("Stop Codex", [codex]);
					next(other, true);
					await warns("Stop Claude Code", [codex, claude]);
					next(again, false);
					await warns("Stop Codex", [claude]);
					// Sharing ends by itself; only the other agent's warning stays.
					goOn();
					(track as { onended?: () => void }).onended!();
					await until(() => calls("end") === 1, "screen ended");
					await Bun.sleep(300);
					expect(noted()).toBe(claude);
					expect(await owed()).toEqual([claude]);
					expect(server.asked.filter((id) => id === title)).toHaveLength(2);
					expect(server.asked.filter((id) => id === again)).toHaveLength(3);
					expect(calls("share")).toBe(1);
				} else if (mode === "lessonSessionStopRetryOvertaken") {
					// The newest job's stop is refused, but the answer waits for the
					// other one. A retry of it goes through first.
					releaseAgain!(true);
					await Bun.sleep(100);
					next(again, false);
					await typed("Stop the job");
					await until(() => server.stopped.includes(again), "retried");
					await Bun.sleep(100);
					release(true);
					await until(() => noted() === failed[0], "the other job only");
					next(title, false);
					await warns("Stop Codex", []);
					goOn();
					await finished();
					await ends([]);
				} else if (mode === "lessonSessionStopRetryDismissed") {
					releaseAgain!(true);
					await Bun.sleep(100);
					next(again, true);
					await warns("Stop the job", failed);
					element("stop-note").querySelector("button")!.click();
					// The older refusal of the dismissed job stays away.
					release(true);
					await until(() => noted() === failed[0], "the other job only");
					await Bun.sleep(200);
					expect(noted()).toBe(failed[0]!);
					// A newer one is shown.
					next(title, true);
					next(again, true);
					await warns("Stop Codex", [...failed, ...failed]);
					goOn();
					await finished();
					await ends([...failed, ...failed]);
				} else if (mode.startsWith("lessonSessionStopDismissed")) {
					// One request holds the older job's answer and the newest one's
					// refusal. The newest is then refused on its own and dismissed.
					const codex = failed[0]!;
					const claude = `Claude Code may not have been stopped: ${other}\nTedix did not do that: No.`;
					releaseAgain!(true);
					await Bun.sleep(100);
					next(again, true);
					await warns("Stop the job", [codex]);
					element("stop-note").querySelector("button")!.click();
					if (mode === "lessonSessionStopDismissedStop") {
						element("stop").click();
						await until(() => calls("end") === 1, "stopped by the person");
						release(true);
						await Bun.sleep(100);
						await ends([]);
						goOn();
						return;
					}
					// After the dismissal: a newer refusal of the same job, or a
					// third job's warning.
					let shown: string[];
					if (mode === "lessonSessionStopDismissedNewer") {
						next(again, true);
						await warns("Stop the job", [codex]);
						shown = [codex];
					} else {
						next(other, true);
						await warns("Stop Claude Code", [claude]);
						shown = [claude];
					}
					// The task waits for the answer that is out, so a newer request
					// takes its place and ends the session.
					(await replacing())();
					await finished();
					await until(() => calls("end") === 1, "session ended", 6000);
					const early = mode === "lessonSessionStopDismissedBefore";
					if (early) {
						release(true);
						await Bun.sleep(200);
						shown = [...shown, codex];
					}
					const shares = calls("share");
					const page = await endedPage();
					/** The lines shown, also after any delayed change. */
					const says = async (lines: string[]) => {
						await Bun.sleep(1000);
						expect(page.note()).toBe(lines.join("\n"));
					};
					await says(shown);
					if (mode === "lessonSessionStopDismissedSession") {
						Object.assign(page.part("prompt"), { value: plum });
						holdLesson = Promise.withResolvers<void>();
						page.part("run").removeAttribute("disabled");
						page.part("run").click();
						await until(() => calls("share") > shares, "newer session");
						release(true);
						await says([]);
						holdLesson.resolve();
						holdLesson = undefined;
						page.part("stop").click();
					} else if (mode === "lessonSessionStopDismissedAgain") {
						// Dismissing here too keeps the earlier dismissal.
						page.part("stop-note").querySelector("button")!.click();
						release(true);
						await says([codex]);
					} else if (!early) {
						release(true);
						await says([...shown, codex]);
					}
					await page.close();
				} else if (
					mode === "lessonSessionStopRetryAfterEnd" ||
					mode === "lessonSessionStopRetryScreenLost"
				) {
					release(true);
					await until(() => noted() === failed[0], "told at once");
					const retried = server.hold(title);
					await typed("Stop Codex");
					await until(() => server.asked.length === 2, "retried");
					if (mode === "lessonSessionStopRetryScreenLost") {
						(track as { onended?: () => void }).onended!();
						await until(() => calls("end") === 1, "screen ended");
						await Bun.sleep(100);
						expect(noted()).toBe(failed[0]!);
						retried(false);
						await until(() => noted() === "", "taken back");
						goOn();
						await Bun.sleep(300);
						expect(noted()).toBe("");
					} else {
						// A newer request takes the task's place and ends the session;
						// the retry stays out.
						(await replacing())();
						await finished();
						const page = await endedPage();
						expect(page.note()).toBe(failed[0]!);
						retried(false);
						await until(() => page.note() === "", "taken back", 2000);
						await page.close();
					}
					expect(server.asked).toEqual([title, title]);
					expect(calls("share")).toBe(1);
				} else if (mode === "lessonSessionStopReplaced") {
					(await replacing())();
					await finished();
					release(true);
					await ends(failed);
				} else if (mode === "lessonSessionStopEarly") {
					// Told while the newer request is out; that request then ends.
					const plan = await replacing();
					release(true);
					await until(() => noted() === failed[0], "told at once");
					plan();
					await finished();
					await ends(failed);
				} else if (mode === "lessonSessionStopConfirmed") {
					(await replacing())();
					await finished();
					release(false);
					await ends([]);
				} else if (mode === "lessonSessionStopPaused") {
					const plan = await replacing();
					// Only a task that acts alone is paused by the person's input.
					// With cards it waits on its card instead.
					if (acts) {
						inputMonitor.write("input\n");
						await until(() => !element("continue").hidden, "paused", 6000);
					} else {
						plan();
						await until(() => !element("review").hidden, "card", 6000);
					}
					release(true);
					await until(() => noted() === failed[0], "told while it waits");
					if (acts) {
						element("continue").click();
						await Bun.sleep(100);
						plan();
					}
					await finished();
					await ends(failed);
				} else if (mode === "lessonSessionStopAsked") {
					// A question answered at once, with the task still to do.
					await typed("What is Claude Code doing?");
					goOn();
					release(true);
					await finished();
					expect(inputs).toHaveLength(1);
					await ends(failed);
				} else if (mode === "lessonSessionStopOtherJob") {
					await typed("Stop Claude Code");
					await until(() => server.stopped.includes(other), "other stopped");
					goOn();
					release(true);
					await finished();
					expect(inputs).toHaveLength(1);
					await ends(failed);
				} else if (mode === "lessonSessionStopRepeated") {
					// The second stop joins the first, so no older refusal can
					// follow a newer confirmed stop of the same job.
					await typed("Stop Codex");
					await Bun.sleep(100);
					expect(server.asked).toEqual([title]);
					release(false);
					await Bun.sleep(200);
					goOn();
					await finished();
					expect(inputs).toHaveLength(1);
					await ends([]);
				} else if (mode === "lessonSessionStopEnded") {
					element("stop").click();
					await until(() => calls("end") === 1, "stopped by the person");
					release(true);
					await Bun.sleep(100);
					await ends([]);
				} else if (mode === "lessonSessionStopCancelled") {
					await typed("cancel");
					await until(() => calls("end") === 1, "cancelled by the person");
					release(true);
					await Bun.sleep(100);
					await ends([]);
				} else if (mode === "lessonSessionStopNextSession") {
					(await replacing())();
					await finished();
					await until(() => calls("end") === 1, "session ended", 6000);
					const page = await endedPage();
					Object.assign(page.part("prompt"), { value: plum });
					holdLesson = Promise.withResolvers<void>();
					const shares = calls("share");
					page.part("run").removeAttribute("disabled");
					page.part("run").click();
					await until(() => calls("share") > shares, "newer session");
					release(true);
					await Bun.sleep(300);
					expect(page.note()).toBe("");
					holdLesson.resolve();
					holdLesson = undefined;
					page.part("stop").click();
					await page.close();
				} else if (mode === "lessonSessionStopOnTime") {
					// Refused while still the newest command, with the task to do.
					release(true);
					await until(() => noted() === failed[0], "told at once");
					goOn();
					await finished();
					expect(inputs).toHaveLength(1);
					await ends(failed);
				} else if (mode === "lessonSessionStopOnTimeTwo") {
					// The newer of two stops is refused while the older is out.
					const releaseOther = server.hold(other);
					await typed("Stop Claude Code");
					await until(() => server.asked.length === 2, "second stop sent");
					releaseOther(true);
					const second = `Claude Code may not have been stopped: ${other}\nTedix did not do that: No.`;
					await until(() => noted() === second, "told at once");
					// The task waits for the older answer, so a newer request takes
					// its place and ends the session.
					(await replacing())();
					await finished();
					release(true);
					expect(inputs).toHaveLength(1);
					await ends([second, ...failed]);
				} else if (mode === "lessonSessionStopOnTimeConfirmed") {
					release(false);
					await Bun.sleep(200);
					goOn();
					await finished();
					expect(inputs).toHaveLength(1);
					await ends([]);
				} else if (mode === "lessonSessionStopOnTimeWatch") {
					// Only a watch is left, and its task takes the caption.
					release(false);
					await typed(watchWords);
					goOn();
					if (!acts) {
						await until(() => !element("review").hidden, "card", 6000);
						element("allow").click();
					}
					await until(
						() => element("caption").textContent === "The apple is selected.",
						"task done",
						6000,
					);
					const releaseOther = server.hold(other);
					await typed("Stop Claude Code");
					releaseOther(true);
					await until(() => noted() !== "", "told beside the watch");
					const note = noted()!;
					expect(note).toStartWith("Claude Code may not have been stopped");
					appeared = true;
					await until(
						() => plans.at(-1)?.task === "click the pear",
						"watched task",
						6000,
					);
					await until(
						() => {
							if (!element("review").hidden) element("allow").click();
							return calls("end") === 1;
						},
						"session ended",
						6000,
					);
					await ends([note]);
				} else if (
					mode === "lessonSessionStopUnordered" ||
					mode === "lessonSessionStopArrived"
				) {
					// Several stops out at once: each is told by its own answer.
					const third = "sort the mail";
					await server.handoff!.start({
						do: "start",
						who: "Cursor",
						job: third,
					});
					const claude = server.hold(other);
					const cursor = server.hold(third);
					await typed("Stop Claude Code");
					await typed("Stop Cursor");
					await until(() => server.asked.length === 3, "stops sent");
					const line = (who: string, job: string) =>
						`${who} may not have been stopped: ${job}\nTedix did not do that: No.`;
					const codexLine = line("Codex", title);
					const claudeLine = line("Claude Code", other);
					const cursorLine = line("Cursor", third);
					(await replacing())();
					await finished();
					await until(() => calls("end") === 1, "session ended", 6000);
					const shares = calls("share");
					if (mode === "lessonSessionStopUnordered") {
						const page = await endedPage();
						const says = (lines: string[]) =>
							until(
								() => page.note() === lines.join("\n"),
								lines.join(" + ") || "no warning",
								1000,
							);
						expect(page.note()).toBe("");
						cursor(true);
						await says([cursorLine]);
						// The first stop stays unanswered.
						await Bun.sleep(3000);
						expect(page.note()).toBe(cursorLine);
						page.part("stop-note").querySelector("button")!.click();
						claude(true);
						await says([claudeLine]);
						release(true);
						await says([claudeLine, codexLine]);
						await page.close();
					} else {
						// Answered between the session's end and the fresh page.
						claude(true);
						cursor(false);
						const page = await endedPage();
						expect(page.note()).toBe(claudeLine);
						await Bun.sleep(3000);
						expect(page.note()).toBe(claudeLine);
						Object.assign(page.part("prompt"), { value: plum });
						holdLesson = Promise.withResolvers<void>();
						page.part("run").removeAttribute("disabled");
						page.part("run").click();
						await until(() => calls("share") > shares, "newer session");
						release(true);
						await Bun.sleep(300);
						expect(page.note()).toBe("");
						holdLesson.resolve();
						holdLesson = undefined;
						page.part("stop").click();
						await page.close();
					}
					expect(calls("share")).toBe(
						shares + (mode === "lessonSessionStopArrived" ? 1 : 0),
					);
					expect(inputs).toHaveLength(1);
				} else if (mode.startsWith("lessonSessionStopHandoff")) {
					// Dismiss on the old page cannot reach the fresh one, so it is
					// off once the warnings are handed over.
					const codex = failed[0]!;
					const claude = `Claude Code may not have been stopped: ${other}\nTedix did not do that: No.`;
					const button = () => element("stop-note").querySelector("button")!;
					const dismiss = () => button().click();
					/** The fresh page's lines, also after any delayed change. */
					const says = async (
						page: Awaited<ReturnType<typeof endedPage>>,
						lines: string[],
					) => {
						await Bun.sleep(500);
						expect(page.note()).toBe(lines.join("\n"));
					};
					if (mode === "lessonSessionStopHandoffStays") {
						// No result to reopen with: this page stays and Dismiss works.
						release(true);
						await until(() => noted() === codex, "told at once");
						const late = server.hold(other);
						await typed("Stop Claude Code");
						await until(() => server.asked.length === 2, "second stop");
						(track as { onended?: () => void }).onended!();
						await until(() => calls("end") === 1, "screen ended");
						await Bun.sleep(100);
						dismiss();
						expect(noted()).toBe("");
						late(true);
						await until(() => noted() === claude, "late refusal");
						dismiss();
						expect(noted()).toBe("");
						expect(server.asked).toEqual([title, other]);
						expect(panel.loads).toBe(1);
						goOn();
					} else {
						let late: ((refused: boolean) => void) | undefined;
						let asked = [title];
						if (mode === "lessonSessionStopHandoffOlder") {
							releaseAgain!(true);
							await Bun.sleep(100);
							next(again, true);
							await warns("Stop the job", [codex]);
							late = release;
							asked = [title, again, again];
						} else {
							release(true);
							await until(() => noted() === codex, "told at once");
							if (mode === "lessonSessionStopHandoffTwo") {
								next(other, true);
								await warns("Stop Claude Code", [codex, claude]);
								asked = [title, other];
							} else if (mode === "lessonSessionStopHandoffNewer") {
								late = server.hold(title);
								await typed("Stop Codex");
								await until(() => server.asked.length === 2, "retried");
								asked = [title, title];
							}
						}
						// A stop still out can keep the task waiting: a newer request
						// then takes its place.
						if (late) {
							const second = Promise.withResolvers<void>();
							holdLesson = second;
							held.resolve();
							await typed("Choose the pear");
							await until(
								() => plans.some(({ task }) => task === "Choose the pear"),
								"newer request planned",
								6000,
							);
							holdLesson = undefined;
							second.resolve();
						} else goOn();
						await finished();
						const shown = noted();
						expect(shown).not.toBe("");
						expect(button().hasAttribute("disabled")).toBe(true);
						dismiss();
						expect(noted()).toBe(shown);
						const page = await endedPage();
						await says(page, [shown]);
						page.part("stop-note").querySelector("button")!.click();
						await says(page, []);
						// A refusal that arrives later is still told.
						if (late) {
							late(true);
							await says(page, [codex]);
						}
						await page.close();
						expect(server.asked.toSorted()).toEqual(asked.toSorted());
						expect(calls("share")).toBe(1);
						expect(inputs).toHaveLength(1);
					}
				} else if (mode === "lessonSessionStopScreenLost") {
					// No result to reopen with: this page stays and tells it.
					(track as { onended?: () => void }).onended!();
					await until(() => calls("end") === 1, "screen ended");
					release(true);
					await until(() => noted() === failed[0], "told after the end");
					goOn();
				}
				expect(server.stopped.includes(title)).toBe(
					mode === "lessonSessionStopOnTimeConfirmed" ||
						mode === "lessonSessionStopOnTimeWatch" ||
						(mode.startsWith("lessonSessionStopRetry") &&
							mode !== "lessonSessionStopRetryDismissed") ||
						mode === "lessonSessionStopConfirmed" ||
						mode === "lessonSessionStopRepeated",
				);
				return;
			}
			if (mode === "lessonSessionLesson") {
				const lesson = "How do I choose the apple?";
				run(lesson);
				await until(() => !element("lesson").hidden, "lesson step shown", 6000);
				await typed("Have Claude rename the pear folder");
				await until(() => plans.length === 2, "planned with the lesson", 6000);
				await until(() => !element("lesson").hidden, "lesson goes on", 6000);
				await Bun.sleep(400);
				expect(plans[1]?.task).toStartWith(lesson);
				expect(posted).toEqual([]);
				expect(inputs).toHaveLength(0);
				expect(calls("approve")).toBe(0);
				expect(calls("end")).toBe(0);
				element("stop").click();
				return;
			}
			if (mode === "lessonSessionOff") {
				// Calling off the only request ends its session, as its result would.
				const held = (holdLesson = Promise.withResolvers<void>());
				run(apple);
				await until(() => plans.length === 1, "typed request planned");
				await typed("Never mind.");
				await until(() => calls("end") === 1, "session ended");
				holdLesson = undefined;
				held.resolve();
				await Bun.sleep(600);
				expect(calls("end")).toBe(1);
				expect(element("status").textContent).toBe("Task cancelled.");
				expect(plans).toHaveLength(1);
				expect(inputs).toHaveLength(0);
				expect(element("review").hidden).toBe(true);
				return;
			}
			if (mode === "lessonSessionPairs") {
				const other = "Open the Codex settings";
				// The ended panel holds the result the task reached.
				const done = async () => {
					await until(() => calls("end") === 1, "task done", 6000);
					expect(element("status").textContent).toBe(
						"done: The apple is selected.",
					);
				};
				const allow = async () => {
					if (acts) return;
					await until(() => !element("review").hidden, "card", 6000);
					expect(inputs).toHaveLength(0);
					element("allow").click();
				};
				let held = (holdLesson = Promise.withResolvers<void>());
				/** Lets every plan held so far answer, and holds no more. */
				const planOn = () => {
					holdLesson = undefined;
					held.resolve();
				};
				run(apple);
				await until(() => plans.length === 1, "typed request planned");
				if (typedPair === "card") {
					planOn();
					if (!acts) await until(() => !element("review").hidden, "card", 6000);
					else await until(() => inputs.length === 1, "input", 6000);
				}
				if (typedPair === "watched") {
					await typed(watchWords);
					planOn();
					await until(() => !element("watch").hidden, "watching");
					held = holdLesson = Promise.withResolvers<void>();
					// The task went on after the watch command, and is held again.
					await until(() => plans.length === 2, "task goes on", 6000);
				}
				jobHolds = [];
				const replacing =
					typedPair === "replaced" || typedPair === "replacedThenStop";
				await typed("What is Codex doing?");
				// The first reply says what the task is, then the command goes out.
				if (typedPair !== "card") {
					planOn();
					if (typedPair === "replacedThenStop")
						held = holdLesson = Promise.withResolvers<void>();
				}
				await until(() => jobHolds?.length === 1, "status out");
				if (typedPair === "refused")
					agentStop = Promise.resolve(
						refusedStop("Codex may not have been stopped: x"),
					);
				if (replacing) {
					await typed(other);
					await until(
						() => plans.at(-1)?.task === other,
						"replacement planned",
						6000,
					);
				}
				if (typedPair !== "replaced") {
					await typed("Stop Codex");
					// The replacement's first reply comes before this goes out.
					if (typedPair === "replacedThenStop") planOn();
					await until(() => jobHolds?.length === 2, "stop out");
				}
				const planned = plans.length;
				if (typedPair === "watched") {
					// Seen while the task waits: it must not take the task's place.
					appeared = true;
					await until(() => element("watch").hidden, "pear seen", 6000);
					await Bun.sleep(300);
					expect(plans).toHaveLength(planned);
					for (const job of jobHolds) job.resolve();
					await allow();
					await until(
						() => plans.at(-1)?.task === "click the pear",
						"watched task",
						6000,
					);
					await until(() => calls("end") === 1, "session ended", 6000);
					// The task acted first, then the watched one was planned.
					expect(inputs).toHaveLength(1);
					expect(
						plans.findIndex(({ task }) => task === "click the pear"),
					).toBeGreaterThanOrEqual(planned + 1);
					expect(posted).toEqual(["status", "stop"]);
					return;
				}
				if (typedPair === "stop") element("stop").click();
				const order = [...jobHolds];
				if (typedPair === "reversed") order.reverse();
				for (const answer of order) {
					answer.resolve();
					await Bun.sleep(100);
				}
				if (typedPair === "stop") {
					await Bun.sleep(600);
					expect(plans).toHaveLength(planned);
					expect(inputs).toHaveLength(0);
				} else if (typedPair === "card" && acts) {
					await done();
				} else if (typedPair !== "replaced") {
					await allow();
					await done();
				} else {
					await allow();
					await until(() => calls("end") === 1, "replacement ended", 6000);
				}
				await until(() => calls("end") === 1, "session ended", 6000);
				await Bun.sleep(400);
				expect(calls("end")).toBe(1);
				if (typedPair !== "stop") expect(inputs).toHaveLength(1);
				expect(posted).toEqual(
					typedPair === "replaced" ? ["status"] : ["status", "stop"],
				);
				if (replacing) {
					const from = plans.findIndex(({ task }) => task === other);
					expect(plans.slice(from).every(({ task }) => task === other)).toBe(
						true,
					);
				} else expect(plans.every(({ task }) => task === apple)).toBe(true);
				return;
			}
			if (mode === "lessonSessionKeep") {
				handedJobs = 1;
				const held = (holdLesson = Promise.withResolvers<void>());
				run(apple);
				await until(() => plans.length === 1, "typed request planned");
				await typed("After that, click the pear");
				for (const words of [
					"Don't cancel",
					"Nicht abbrechen",
					"Don't stop Codex",
					"Kill Codex",
				])
					await typed(words);
				expect(inputs).toHaveLength(0);
				holdLesson = undefined;
				held.resolve();
				await until(() => posted.length === 1, "job request", 6000);
				if (!acts) {
					await until(() => !element("review").hidden, "card", 6000);
					expect(inputs).toHaveLength(0);
					element("allow").click();
				}
				await until(() => inputs.length === 1, "apple clicked", 6000);
				await until(
					() => plans.at(-1)?.task.includes("click the pear") === true,
					"next step",
					6000,
				);
				expect(posted).toEqual(["which"]);
				// The task and its next step stayed, and no command became either.
				for (const { task } of plans) {
					expect(task).toStartWith(apple);
					expect(task).not.toMatch(/cancel|abbrechen|Codex/);
				}
				element("stop").click();
				return;
			}
			if (mode === "lessonSessionTask") {
				const held = (holdLesson = Promise.withResolvers<void>());
				run(apple);
				await until(() => plans.length === 1, "typed request planned");
				await typed("What is Codex doing?");
				const again = (holdLesson = Promise.withResolvers<void>());
				held.resolve();
				// Answered, and the task is planned again.
				await until(() => plans.length === 2, "task goes on");
				await typed(watchWords);
				holdLesson = undefined;
				again.resolve();
				if (!acts) {
					await until(() => !element("review").hidden, "card", 6000);
					element("allow").click();
				}
				await until(
					() => element("caption").textContent === "The apple is selected.",
					"task done",
					6000,
				);
				expect(posted).toEqual(["status"]);
				expect(inputs).toHaveLength(1);
				// The watch set while it ran keeps the session open.
				await Bun.sleep(300);
				expect(calls("end")).toBe(0);
				expect(element("watch").hidden).toBe(false);
				appeared = true;
			} else {
				run(watchWords);
				await until(() => !element("watch").hidden, "watching");
				await typed("What is Codex doing?");
				await until(() => posted.length === 1, "status");
				await typed("Ask Codex to tidy the folder");
				await until(() => posted.length === 2, "job");
				await Bun.sleep(300);
				expect(calls("end")).toBe(0);
				expect(element("watch").hidden).toBe(false);
				for (const words of [
					"Don't stop watching",
					"Nicht aufhören zu beobachten",
				]) {
					await typed(words);
					await Bun.sleep(300);
					expect(element("watch").hidden).toBe(false);
					expect(calls("end")).toBe(0);
					expect(plans).toHaveLength(0);
				}
				await typed("stop watching");
				expect(posted).toEqual(["status", "start"]);
			}
			await until(() => calls("end") === 1, "session ended", 6000);
			await Bun.sleep(300);
			expect(calls("end")).toBe(1);
			if (mode === "lessonSessionWatch") {
				expect(plans).toHaveLength(0);
				expect(inputs).toHaveLength(0);
			}
			return;
		}
		element("start").click();
		await until(() => {
			if (element("label").textContent === "Sharing stopped")
				throw Error(element("status").textContent ?? "Sharing stopped");
			return processor.onaudioprocess !== null;
		}, "synthetic audio listener");
		expect(restored).toEqual(mode === "backgroundJob" ? [] : [30]);
		audio();

		if (mode === "liveVoice") {
			const deliver = (type: string, fields: object) =>
				channel.dispatchEvent(
					new MessageEvent("message", {
						data: JSON.stringify({ type, ...fields }),
					}),
				);
			const voice = (frames: number, level = 0) => {
				for (let i = 0; i < frames; i++) audio(level);
			};
			const transcript = (delta: string) =>
				deliver("session.input_transcript.delta", { delta });
			const request = (id: string) =>
				deliver("session.delegation.created", { delegation: { id } });
			/** Past the quiet after which a sentence is over. */
			const sentenceOver = () => Bun.sleep(1400);
			const receipts = (id: string) =>
				channel.send.mock.calls
					.map(([data]) => JSON.parse(data))
					.filter(
						(event) =>
							event.type === "session.thinking.append" &&
							event.delegation_id === id,
					)
					.map((event) => event.content);
			if (spokenStop === "nothingPending") {
				const answered = async (heard: string, reply: string) => {
					transcript(heard);
					await Bun.sleep(2200);
					deliver("session.output_transcript.delta", { delta: reply });
					await until(
						() => element("caption").textContent?.includes(reply) === true,
						`reply to ${heard}`,
					);
					expect(element("caption").textContent).not.toContain("Cancelled");
				};
				// A "No." to live voice's own question calls nothing off.
				deliver("session.output_transcript.delta", { delta: "This one?" });
				await answered("No.", "Which one do you mean?");
				await answered(" Never mind.", "All right.");
				expect(calls("end")).toBe(0);
				element("stop").click();
				return;
			}
			if (spokenStop === "idleNoiseReply") {
				const caption = () => element("caption").textContent;
				const reply = (delta: string, times = {}) =>
					deliver("session.output_transcript.delta", { delta, ...times });
				const noise = () => {
					const before = calls("cancel-actions");
					voice(4, 0.1);
					voice(8);
					expect(calls("cancel-actions")).toBe(before + 1);
				};
				noise();
				const heard = "Was that a bump?";
				reply(heard, { end_ms: 900 });
				await until(() => caption() === heard, "reply without a transcript");

				noise();
				expect(caption()).toBe("");
				reply(" Old fragment.", { start_ms: 1800, end_ms: 2000 });
				reply(" Untimed fragment.");
				await Bun.sleep(0);
				expect(caption()).toBe("");
				const fresh = "I heard it again.";
				reply(fresh, { start_ms: 3100, end_ms: 3600 });
				await until(() => caption() === fresh, "fresh timed reply");
				reply(" All quiet now.");
				await Bun.sleep(0);
				expect(caption()).toBe(`${fresh} All quiet now.`);
				expect(plans).toHaveLength(0);
				expect(inputs).toHaveLength(0);
				element("stop").click();
				return;
			}
			if (typeof spokenStop === "object" && "late" in spokenStop) {
				const {
					off,
					onset,
					pause = 1400,
					after = 1500,
					during,
					keep,
					idle,
					unsure,
				} = spokenStop.late;
				const cancellation = unsure
					? "I didn't start that. Say it again if you still want it."
					: "Cancelled. Wait for a new request.";
				const newOnset = () => {
					voice(8);
					voice(4, 0.1);
				};
				if (idle) deliver("session.output_transcript.delta", { delta: "Hm?" });
				else transcript(pear + ".");
				await Bun.sleep(pause);
				if (onset) newOnset();
				for (const [index, part] of off.entries()) {
					if (index) await Bun.sleep(300);
					transcript(" " + part);
					if (during && index === 0) request("late");
				}
				await Bun.sleep(after);
				if (keep) {
					request("late");
					const task = `${pear}. ${off.join(" ")}`;
					if (!acts) {
						await until(() => !element("review").hidden, "continuation review");
						expect(element("intent").textContent).toBe(task);
						expect(inputs).toEqual([]);
						expect(calls("approve")).toBe(0);
						element("allow").click();
					}
					await until(() => receipts("late").length > 0, "continuation reply");
					expect(plans[0]?.task).toBe(task);
					expect(plans.every((plan) => plan.task === task)).toBe(true);
					expect(inputs.map(({ x }) => x)).toEqual([250]);
					expect(calls("approve")).toBe(1);
					element("stop").click();
					return;
				}
				const asked = async (id: string) => {
					if (!during || id !== "late") request(id);
					// Past the end of a sentence that has no full stop.
					await Bun.sleep(1400);
					if (!element("review").hidden) element("allow").click();
					await Bun.sleep(300);
					return {
						replies: receipts(id),
						planned: plans.map(({ task }) => task),
						inputs: inputs.length,
						card: !element("review").hidden,
						cancelled: element("caption").textContent === cancellation,
					};
				};
				const gone = {
					replies: [cancellation],
					planned: [],
					inputs: 0,
					card: false,
					cancelled: true,
				};
				if (idle)
					expect(element("caption").textContent).not.toContain("Cancelled");
				else {
					expect(await asked("late")).toEqual(gone);
					// Asked again much later, as a retry would be.
					await Bun.sleep(2000);
					element("allow").click();
					expect(await asked("later")).toEqual(gone);
				}
				expect(calls("approve")).toBe(0);
				expect(calls("end")).toBe(0);
				// After a call-off only a new onset opens a turn.
				if (!idle || onset) newOnset();
				transcript(" " + apple);
				request("fresh");
				if (!acts) {
					await until(() => !element("review").hidden, "apple review");
					expect(element("intent").textContent).toBe(apple);
					element("allow").click();
				}
				await until(() => inputs.length === 1, "apple click");
				await until(() => receipts("fresh").length > 0, "apple reply");
				expect(plans.every(({ task }) => task === apple)).toBe(true);
				expect(inputs.map(({ x }) => x)).toEqual([750]);
				element("stop").click();
				return;
			}
			if (typeof spokenStop === "object" && "watch" in spokenStop) {
				const { sound, oneOnset, pending, ends } = spokenStop.watch;
				const planned = () => plans.map(({ task }) => task);
				const field = element("correction") as InstanceType<
					typeof browser.HTMLInputElement
				>;
				element("revise").click();
				await until(() => !field.hidden, "typed watch opens");
				field.value = "When the pear appears, click the pear";
				for (const type of ["keydown", "keyup"])
					field.dispatchEvent(
						new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
					);
				await until(() => !element("watch").hidden, "watching");
				if (pending) {
					voice(4, 0.1);
					transcript(pear);
					request("pear");
					await until(() => plans.length === 1, "pear plan");
					if (!acts) {
						oldPlan.resolve();
						await until(() => !element("review").hidden, "pear review");
					}
					// Quiet, so that the sound below opens a new mic onset.
					voice(8);
				}
				if (sound) {
					// A typed command is over, so only a new onset opens a turn.
					if (sound[0].endsWith(".")) voice(4, 0.1);
					transcript(sound[0]);
					// A closed sentence ends once it has been quiet for a while.
					await Bun.sleep(sound[0].endsWith(".") ? 1500 : 500);
					if (sound[0].endsWith(".")) voice(8);
					if (!oneOnset) voice(4, 0.1);
					await Bun.sleep(20);
					transcript(sound[1]);
					await Bun.sleep(2500);
				}
				if (sound?.[1] === " Scratch that.") {
					expect(element("caption").textContent).toBe(
						"I didn't start that. Say it again if you still want it.",
					);
					expect(planned()).not.toContain(pear);
				}
				oldPlan.resolve();
				const notice =
					"Cancelled, and stopped watching. Wait for a new request.";
				if (ends) {
					expect(element("watch").hidden).toBe(true);
					expect(element("caption").textContent).toBe(notice);
					expect(receipts("pear")).toEqual(pending ? [notice] : []);
					if (pending && !acts) element("allow").click();
				} else expect(element("watch").hidden).toBe(false);
				// What was watched for shows up only now.
				appeared = true;
				if (ends) {
					await Bun.sleep(3500);
					expect(planned()).toEqual(pending ? [pear] : []);
					expect(inputs).toHaveLength(0);
					expect(element("caption").textContent).toBe(notice);
					expect(element("review").hidden).toBe(true);
				} else
					await until(
						() => planned().includes("click the pear"),
						"watched task",
						8000,
					);
				expect(calls("end")).toBe(0);
				element("stop").click();
				return;
			}
			if (typeof spokenStop === "object" && "idle" in spokenStop) {
				const reply = "Which one do you mean?";
				const [first = "", ...rest] = spokenStop.idle;
				transcript(first);
				// The page takes the piece before the microphone hears more.
				await Bun.sleep(100);
				if (spokenStop.onset) {
					voice(8);
					voice(4, 0.1);
				}
				for (const piece of rest) {
					await Bun.sleep(300);
					transcript(piece);
				}
				await Bun.sleep(2200);
				deliver("session.output_transcript.delta", { delta: reply });
				await until(
					() => element("caption").textContent?.includes(reply) === true,
					"idle reply",
				);
				expect(element("caption").textContent).not.toContain("Cancelled");
				// A request that arrives late for the note's words is called off.
				request("late");
				await until(() => receipts("late").length > 0, "late answer");
				expect(receipts("late")).toEqual([
					"Cancelled. Wait for a new request.",
				]);
				expect(plans).toHaveLength(0);
				voice(8);
				voice(4, 0.1);
				transcript(" " + apple);
				request("apple");
				if (!acts) {
					await until(() => !element("review").hidden, "apple review");
					element("allow").click();
				}
				await until(() => inputs.length === 1, "apple click");
				expect(inputs.map(({ x }) => x)).toEqual([750]);
				expect(calls("end")).toBe(0);
				element("stop").click();
				return;
			}
			if (typeof spokenStop === "object" && "unclosed" in spokenStop) {
				const cancellation = "Cancelled. Wait for a new request.";
				const [first = "", ...rest] = spokenStop.unclosed;
				transcript(pear);
				request("pear");
				await until(() => plans.length === 1, "pear plan");
				if (!acts) {
					oldPlan.resolve();
					await until(() => !element("review").hidden, "pear review");
				}
				if (spokenStop.onset) {
					voice(8);
					voice(4, 0.1);
				}
				transcript(first);
				for (const piece of rest) {
					await Bun.sleep(300);
					transcript(piece);
				}
				await Promise.resolve();
				// A late plan, or Allow on the open card, while the note is open.
				if (acts) oldPlan.resolve();
				else element("allow").click();
				await Bun.sleep(300);
				expect(inputs).toHaveLength(0);
				await until(
					() => element("caption").textContent === cancellation,
					"cancel notice",
				);
				await sentenceOver();
				expect(element("review").hidden).toBe(true);
				expect(inputs).toHaveLength(0);
				expect(receipts("pear")).toEqual([cancellation]);
				expect(calls("end")).toBe(0);
				// Asked once more, the new request runs.
				voice(8);
				voice(4, 0.1);
				transcript(" " + apple);
				request("apple");
				if (!acts) {
					await until(() => !element("review").hidden, "apple review");
					expect(element("intent").textContent).toBe(apple);
					element("allow").click();
				}
				await until(() => inputs.length === 1, "apple click");
				await until(() => receipts("apple").length > 0, "apple reply");
				expect(inputs.map(({ x }) => x)).toEqual([750]);
				element("stop").click();
				return;
			}
			if (typeof spokenStop === "object" && "pauses" in spokenStop) {
				const { pauses, then } = spokenStop;
				const done = "done: The apple is selected.";
				transcript(pear);
				request("pear");
				await until(() => plans.length === 1, "delegated plan pending");
				for (const [index, pause] of pauses.entries()) {
					inputMonitor.write(pause === "move" ? "move\n" : "input\n");
					// A click needs Continue. A still pointer resumes by itself.
					await until(
						() =>
							element("continue").hidden === (pause === "move" || !acts) &&
							element("label").textContent?.startsWith("Paused") === true,
						`takeover ${index}`,
					);
					expect(receipts("pear")).toEqual([]);
					// The last pause is left standing for what ends it.
					if (then && then !== "spokenAfter" && index === pauses.length - 1)
						break;
					// Cards: a takeover ends the task instead of pausing it.
					if (!acts) break;
					if (pause === "click") element("continue").click();
					await until(
						() => calls("continue") === index + 1 && element("continue").hidden,
						`resume ${index}`,
					);
					// The main process has answered; the task is looking again.
					await Bun.sleep(50);
				}
				if (then === "stop") {
					element("stop").click();
					oldPlan.resolve();
					await Bun.sleep(900);
					expect(receipts("pear")).toEqual([]);
					expect(inputs).toHaveLength(0);
					return;
				}
				if (then === "saidStop" || then === "muted") {
					if (then === "muted") element("mute").click();
					else {
						voice(8);
						voice(4, 0.1);
						transcript(" Stop.");
						await until(() => calls("end") === 1, "spoken Stop");
					}
					element("continue").click();
					oldPlan.resolve();
					await Bun.sleep(900);
					expect(receipts("pear")).toEqual([]);
					expect(inputs).toHaveLength(0);
					element("stop").click();
					return;
				}
				if (then === "spoken" || then === "spokenAfter") {
					// Speech over the pause replaces the task, as typed words do.
					const said = `${pear}\nThat got no reply yet. They then said: ${apple}`;
					voice(8);
					voice(4, 0.1);
					transcript(" " + apple);
					request("apple");
					await Bun.sleep(100);
					// A Continue meant for the old request has nothing to resume.
					element("continue").click();
					// Only now does the old request's plan answer.
					oldPlan.resolve();
					if (!acts) {
						// The replacement needs its own approval.
						await until(() => !element("review").hidden, "fresh review");
						expect(element("intent").textContent).toContain(apple);
						expect(inputs).toHaveLength(0);
						element("allow").click();
					}
					await until(() => receipts("apple").length > 0, "replacement reply");
					element("continue").click();
					await Bun.sleep(900);
					expect(plans.at(-1)?.task).toBe(said);
					expect(receipts("pear")).toEqual([]);
					expect(receipts("apple")).toEqual([done]);
					expect(inputs.map(({ x }) => x)).toEqual([750]);
					expect(element("continue").hidden).toBe(true);
					expect(element("label").textContent).not.toContain("Paused");
					element("stop").click();
					return;
				}
				if (then === "command" || then === "typedCommand") {
					// A command is no Continue: the task the person paused stays off.
					oldPlan.resolve();
					await Bun.sleep(100);
					const words = "Stop watching.";
					if (then === "command") {
						voice(8);
						voice(4, 0.1);
						transcript(" " + words);
						request("command");
					} else {
						const field = element("correction") as InstanceType<
							typeof browser.HTMLInputElement
						>;
						element("revise").click();
						await until(() => !field.hidden, "typed command opens");
						field.value = words;
						for (const type of ["keydown", "keyup"])
							field.dispatchEvent(
								new browser.KeyboardEvent(type, {
									key: "Enter",
									bubbles: true,
								}),
							);
					}
					await until(
						() => element("caption").textContent !== "",
						"command answer",
					);
					element("continue").click();
					await Bun.sleep(900);
					expect(inputs).toHaveLength(0);
					expect(receipts("pear")).toEqual([]);
					expect(element("continue").hidden).toBe(true);
					expect(element("label").textContent).toBe(
						"Paused task cancelled · Ask again to go on.",
					);
					element("stop").click();
					return;
				}
				if (then === "newer") {
					const field = element("correction") as InstanceType<
						typeof browser.HTMLInputElement
					>;
					element("revise").click();
					await until(() => !field.hidden, "typed correction opens");
					field.value = apple;
					for (const type of ["keydown", "keyup"])
						field.dispatchEvent(
							new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
						);
					oldPlan.resolve();
					await until(() => inputs.length === 1, "newer request clicks");
					await Bun.sleep(900);
					expect(receipts("pear")).toEqual([]);
					expect(inputs.map(({ x }) => x)).toEqual([750]);
					element("stop").click();
					return;
				}
				oldPlan.resolve();
				await until(() => receipts("pear").length > 0, "delegation reply");
				await Bun.sleep(900);
				if (acts) {
					expect(receipts("pear")).toEqual([done]);
					expect(element("caption").textContent).toBe("The apple is selected.");
					expect(inputs.map(({ x }) => x)).toEqual([250]);
				} else {
					expect(receipts("pear")).toEqual([
						"You used the mouse or keyboard, so I stopped. Ask again to go on.",
					]);
					expect(inputs).toHaveLength(0);
					expect(element("review").hidden).toBe(true);
				}
				expect(calls("end")).toBe(0);
				element("stop").click();
				return;
			}
			if (
				spokenStop === "splitSoundWithOnset" ||
				spokenStop === "splitSoundWithStop" ||
				spokenStop === "splitSoundSlow"
			) {
				const innerStop = spokenStop === "splitSoundWithStop";
				/** The note outlasts the quiet gap while the step is still planned. */
				const slow = spokenStop === "splitSoundSlow";
				transcript(pear);
				request("pear");
				await until(() => plans.length === 1, "pear plan");
				if (!slow) {
					oldPlan.resolve();
					await until(() => !element("review").hidden, "pear review");
				}
				transcript(innerStop ? "(bus" : "[wind");
				await Bun.sleep(500);
				voice(4, 0.1);
				await Bun.sleep(slow ? 200 : 20);
				transcript(innerStop ? " Stop." : " blowing");
				if (slow) {
					await Bun.sleep(300);
					transcript(" hard");
					await Bun.sleep(250);
					transcript("]");
					await Bun.sleep(50);
				}
				request("noise");
				request("noise");
				if (!slow) {
					await Bun.sleep(280);
					transcript(innerStop ? ")" : "]");
				}
				await sentenceOver();
				if (slow) oldPlan.resolve();
				expect(calls("end")).toBe(0);
				if (!acts) {
					await until(() => !element("review").hidden, "kept pear review");
					expect(inputs).toHaveLength(0);
					element("allow").click();
				}
				await until(() => inputs.length === 1, "pear click");
				await until(() => receipts("pear").length > 0, "pear reply");
				voice(8);
				voice(4, 0.1);
				transcript(" " + apple);
				request("apple");
				request("apple");
				if (!acts) {
					await until(() => !element("review").hidden, "apple review");
					expect(element("intent").textContent).toBe(apple);
					element("allow").click();
				}
				await until(() => inputs.length === 2, "apple click");
				await until(() => receipts("apple").length > 0, "apple reply");
				expect(receipts("pear")).toEqual(["done: The apple is selected."]);
				expect(receipts("apple")).toEqual(["done: The apple is selected."]);
				expect(receipts("noise")).toEqual([]);
				expect([...new Set(plans.map(({ task }) => task))]).toEqual([
					pear,
					apple,
				]);
				expect(inputs.map(({ x }) => x)).toEqual([250, 750]);
				element("stop").click();
				return;
			}
			if (typeof spokenStop === "object" && "doubt" in spokenStop) {
				const { doubt, at } = spokenStop;
				const planner = "Cancelled planner";
				const cancellation = "Cancelled. Wait for a new request.";
				if (doubt === "freshSpeech") {
					const { note } = spokenStop;
					transcript(pear);
					request(planner);
					await until(() => plans.length === 1, "original planner pending");
					transcript("[noi");
					await Bun.sleep(600);
					if (note !== "no-stop") transcript(" Stop.");
					if (!acts) {
						oldPlan.resolve();
						await until(() => !element("review").hidden, "original review");
					}
					if (note === "closed") {
						await Bun.sleep(300);
						transcript("]");
					} else if (note === "pointer") {
						inputMonitor.write("input\n");
						await until(() => !element("continue").hidden, "pointer pause");
					}
					await Bun.sleep(at - (note === "closed" ? 900 : 600));
					voice(8);
					voice(4, 0.1);
					transcript(" " + apple);
					await Promise.resolve(); // The channel delivers the transcript in a microtask.
					if (!acts && !element("review").hidden) {
						// A held Allow must still be stale if the note expires into fresh speech.
						element("allow").click();
						expect(inputs).toHaveLength(0);
					}
					// Before the note expires, nothing tells these words from its sound.
					if (note !== "closed" && at < 1800) {
						request("fresh");
						oldPlan.resolve();
						await until(() => receipts("fresh").length > 0, "held words reply");
						expect(receipts("fresh")).toEqual([cancellation]);
						expect(receipts(planner)).toEqual([cancellation]);
						expect(element("caption").textContent).toBe(cancellation);
						expect(plans.map(({ task }) => task)).toEqual([pear]);
						expect(inputs).toHaveLength(0);
						voice(8);
						voice(4, 0.1);
						transcript(" " + apple);
						request("again");
						if (!acts) {
							await until(() => !element("review").hidden, "repeated review");
							expect(element("intent").textContent).toBe(apple);
							element("allow").click();
						}
						await until(
							() => receipts("again").length > 0,
							"repeated request reply",
						);
						expect(receipts("again")).toEqual(["done: The apple is selected."]);
						expect(inputs.map(({ x }) => x)).toEqual([750]);
						expect(calls("end")).toBe(0);
						element("stop").click();
						return;
					}
					if (acts) {
						request("fresh");
						request("fresh");
						oldPlan.resolve();
					} else {
						await Bun.sleep(3000 - at);
						// Allow belongs to the old review; the fresh request has no card yet.
						element("allow").click();
						await Bun.sleep(250);
						expect(inputs.map(({ x }) => x)).toEqual([]);
						expect(element("review").hidden).toBe(true);
						expect(calls("approve")).toBe(0);
						request("fresh");
						request("fresh");
						await until(() => !element("review").hidden, "fresh review");
						expect(element("intent").textContent).toBe(apple);
						expect(inputs).toHaveLength(0);
						element("allow").click();
					}
					await until(() => inputs.length > 0, "first click");
					expect(inputs.map(({ x }) => x)).toEqual([750]);
					await until(
						() => receipts("fresh").length > 0,
						"fresh delegation reply",
					);
					expect(receipts("fresh")).toEqual(["done: The apple is selected."]);
					expect(
						plans.filter(({ steps }) => !steps.length).map(({ task }) => task),
					).toEqual([pear, apple]);
					expect(
						plans
							.slice(1)
							.every(
								({ task, steps }) =>
									task === apple && !steps.join("\n").includes(pear),
							),
					).toBe(true);
					if (note !== "closed")
						expect(receipts(planner)).toEqual([cancellation]);
					expect(element("review").hidden).toBe(true);
					expect(element("continue").hidden).toBe(true);
					expect(calls("end")).toBe(0);
					element("stop").click();
					return;
				}
				const schedule = globalThis.setTimeout;
				const clear = globalThis.clearTimeout;
				let expiry:
					| { timer: ReturnType<typeof setTimeout>; run: () => void }
					| undefined;
				replace(globalThis, "setTimeout", (run: () => void, ms: number) => {
					const timer = schedule(run, ms);
					if (ms === 60_000) expiry = { timer, run };
					return timer;
				});
				replace(
					globalThis,
					"clearTimeout",
					(timer: ReturnType<typeof setTimeout>) => {
						if (expiry?.timer === timer) expiry = undefined;
						clear(timer);
					},
				);
				let delayedTakeover: (() => void) | undefined;
				if (doubt === "crossing") {
					const send = panel.webContents.send;
					panel.webContents.send = (name, ...args) => {
						if (name === "mac-assist:takeover" && args[1] === "move") {
							delayedTakeover = () => send(name, ...args);
							return false;
						}
						return send(name, ...args);
					};
				}
				const freshSpeech = () => {
					voice(8);
					voice(4, 0.1);
					transcript(apple);
					request("fresh");
				};

				transcript(pear);
				if (doubt === "delegation") await sentenceOver();
				else {
					request(planner);
					await until(() => plans.length === 1, "original planner pending");
				}
				transcript("[noi");
				await Bun.sleep(600);
				transcript(" Stop.");
				if (doubt === "review") {
					oldPlan.resolve();
					await until(() => !element("review").hidden, "held review visible");
				}
				await Bun.sleep(Math.max(0, at - 600));
				if (doubt === "click" || doubt === "move" || doubt === "crossing") {
					inputMonitor.write(doubt === "click" ? "input\n" : "move\n");
					if (doubt !== "crossing" && at < 1800)
						await until(
							() => element("label").textContent?.startsWith("Paused") === true,
							"pointer takes over while Stop is held",
						);
					if (doubt === "click" && at < 1800) element("continue").click();
				} else if (doubt === "delegation") {
					request("cancelled");
					request("cancelled");
				}
				const continueAt = 3000;
				const lateClick = at >= 1800 && doubt === "click";
				const freshAt = 2500;
				if (lateClick) {
					await Bun.sleep(continueAt - at);
					element("continue").click();
				}
				if (doubt === "crossing") {
					await Bun.sleep(freshAt - at);
					expect(delayedTakeover).toBeDefined();
					delayedTakeover!();
					expect(element("label").textContent).not.toContain("Paused");
					expect(receipts(planner)).toEqual([cancellation]);
					freshSpeech();
				}
				await Bun.sleep(
					3200 - (lateClick ? continueAt : doubt === "crossing" ? freshAt : at),
				);
				oldPlan.resolve();
				if (doubt === "crossing") {
					await until(
						() => receipts("fresh").length === 1,
						"fresh request survives the late plan",
					);
					expect(inputs).toHaveLength(1);
					expect(plans[0]?.task).toBe(pear);
					expect([...new Set(plans.slice(1).map(({ task }) => task))]).toEqual([
						apple,
					]);
					expect(receipts(planner)).toEqual([cancellation]);
					expect(calls("end")).toBe(0);
					element("stop").click();
					return;
				}
				await Bun.sleep(800);
				// Advance only a still-armed takeover to its real deadline.
				expiry?.run();
				expect(inputs).toHaveLength(0);
				expect(plans.map(({ task }) => task)).toEqual(
					doubt === "delegation" ? [] : [pear],
				);
				expect(calls("end")).toBe(0);
				expect(element("label").textContent).not.toContain("Paused");
				expect(element("continue").hidden).toBe(true);
				expect(element("review").hidden).toBe(true);
				element("allow").click();
				expect(calls("approve")).toBe(0);
				if (doubt === "review") {
					const field = element("correction") as InstanceType<
						typeof browser.HTMLInputElement
					>;
					element("revise").click();
					await until(() => !field.hidden, "typed correction opens");
					field.value = apple;
					for (const type of ["keydown", "keyup"])
						field.dispatchEvent(
							new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
						);
				} else freshSpeech();
				await until(
					() => plans.at(-1)?.task === apple,
					"fresh request is clean",
				);
				expect(plans.at(-1)?.steps.join("\n")).not.toContain(pear);
				if (doubt === "review") {
					await until(() => !element("review").hidden, "fresh review");
					element("allow").click();
				}
				await until(() => inputs.length === 1, "fresh request sends input");
				expect(
					receipts(doubt === "delegation" ? "cancelled" : planner),
				).toEqual([cancellation]);
				expect(calls("end")).toBe(0);
				element("stop").click();
				return;
			}
			if (agentJobs) {
				voice(1, 0.1);
				voice(8);
				transcript("Stop Codex");
				request("jobs");
				const told = () =>
					channel.send.mock.calls
						.map(([data]) => JSON.parse(data))
						.find(({ type }) => type === "session.thinking.append");
				await until(() => !!told(), "live voice told of the jobs");
				jobsSeen = {
					caption: element("caption").textContent ?? "",
					told: told().content,
				};
				if (!agentStop) {
					element("stop").click();
					return;
				}
				// Live voice drops after a refusal that only the caption showed.
				const note = () =>
					element("stop-note").hidden
						? ""
						: element("stop-note").querySelector("span")!.textContent;
				const line = (await agentStop).text;
				expect(jobsSeen.caption).toBe(line);
				expect(note()).toBe("");
				channel.dispatchEvent(new Event("close"));
				await until(() => calls("end") === 1, "session ended");
				await Bun.sleep(600);
				expect(element("status").textContent).toBe(
					"Live voice disconnected. Sharing stopped.",
				);
				expect(note()).toBe(line);
				expect(agentJobs).toEqual(["stop"]);
				expect(calls("end")).toBe(1);
				expect(plans).toHaveLength(0);
				expect(inputs).toHaveLength(0);
				return;
			}
			if (spokenStop) {
				const live = () => {
					expect(microphone.stop).not.toHaveBeenCalled();
					expect(track.stop).not.toHaveBeenCalled();
					expect(element("label").textContent).not.toBe("Sharing stopped");
				};
				const stopped = () =>
					element("label").textContent === "Sharing stopped";
				const assertShutdown = () => {
					expect(microphone.stop).toHaveBeenCalledTimes(1);
					expect(track.stop).toHaveBeenCalled();
					expect(processor.onaudioprocess).toBeNull();
					expect(channel.send).toHaveBeenCalledWith('{"type":"session.close"}');
					expect(closePeer).toHaveBeenCalledTimes(1);
					expect(element("review").hidden).toBe(true);
					expect(calls("approve")).toBe(0);
					expect(inputs).toHaveLength(0);
					expect(calls("end")).toBe(1);
				};
				/** A sound the microphone takes for new speech, with no words. */
				const noise = () => {
					voice(8);
					voice(4, 0.1);
					voice(8);
				};
				if (spokenStop === "followUp") noise();
				transcript(pear);
				if (
					typeof spokenStop === "string" &&
					(spokenStop.startsWith("handoff") ||
						spokenStop.startsWith("ambiguous"))
				) {
					const early =
						spokenStop === "handoff600" || spokenStop === "ambiguous600";
					const clear =
						spokenStop === "handoff600" || spokenStop === "handoff1100";
					await Bun.sleep(early ? 600 : 1100);
					if (clear) {
						voice(4, 0.1);
						voice(8);
					}
					transcript(early ? " Stop." : " . Stop.");
					request("pear");
					if (clear) {
						await until(stopped, "standalone Stop before handoff", 1600);
						expect(plans).toHaveLength(0);
						assertShutdown();
					} else {
						await until(
							() => plans.length > 0,
							"undivided request reaches planner",
						);
						expect(plans[0]?.task).toBe(pear + (early ? " Stop." : " . Stop."));
						live();
						element("stop").click();
					}
					return;
				}
				request("pear");
				if (typeof spokenStop === "object" && "afterHandoff" in spokenStop) {
					await until(() => plans.length === 1, "pear plan held");
					const review = () =>
						until(() => !element("review").hidden, "review card");
					if (spokenStop.plan === "card-open") {
						oldPlan.resolve();
						await review();
					}
					if (spokenStop.onset) noise();
					const [first, ...rest] = spokenStop.afterHandoff;
					transcript(" " + first);
					// Live voice can delegate and the old plan can arrive mid-sentence.
					request("follow-up");
					if (spokenStop.plan !== "late") oldPlan.resolve();
					if (spokenStop.plan === "card-open") element("allow").click();
					await Bun.sleep(150);
					expect(calls("approve")).toBe(0);
					if (spokenStop.plan !== "card-open")
						expect(element("review").hidden).toBe(true);
					for (const part of rest) transcript(part);
					await sentenceOver();
					if (spokenStop.outcome === "stop") {
						await until(stopped, "positive Stop ends sharing");
						assertShutdown();
						expect(receipts("pear")).toEqual([]);
						return;
					}
					if (spokenStop.outcome === "continue") {
						if (!acts) {
							await review();
							expect(element("intent").textContent).toBe(pear);
							expect(receipts("pear")).toEqual([]);
							element("allow").click();
						}
						await until(
							() => element("caption").textContent === "The apple is selected.",
							"resumed task finishes",
						);
						live();
						expect(inputs.map(({ x }) => x)).toEqual([250]);
						expect(calls("approve")).toBe(1);
						expect(plans.every(({ task }) => task === pear)).toBe(true);
						expect(receipts("follow-up")).toEqual([
							"Continuing the current request.",
						]);
						expect(receipts("pear")).toEqual(["done: The apple is selected."]);
						element("stop").click();
						return;
					}
					if (spokenStop.outcome === "addition") {
						for (const [index, x] of [250, 500].entries()) {
							if (!acts) {
								await review();
								expect(element("intent").textContent).toBe(followOn!);
								expect(inputs).toHaveLength(index);
								element("allow").click();
							}
							await until(() => inputs.length > index, "follow-on input");
							expect(inputs[index]?.x).toBe(x);
						}
						await until(
							() => receipts("follow-up").length === 1,
							"follow-on reply",
						);
						expect([...new Set(plans.map(({ task }) => task))]).toEqual([
							pear,
							followOn!,
						]);
						expect(inputs).toHaveLength(2);
						expect(calls("approve")).toBe(2);
						element("stop").click();
						return;
					}
					if (spokenStop.plan === "late") {
						oldPlan.resolve();
						await Bun.sleep(300);
					}
					request("late-follow-up");
					await until(
						() => receipts("late-follow-up").length === 1,
						"late reply",
					);
					expect(receipts("late-follow-up")[0]).toMatch(
						/cancelled|didn't start/i,
					);
					expect(plans.map(({ task }) => task)).toEqual([pear]);
					expect(inputs).toEqual([]);
					expect(calls("approve")).toBe(0);
					expect(element("review").hidden).toBe(true);
					expect(receipts("pear")).toHaveLength(1);
					expect(receipts("pear")[0]).toMatch(/cancelled|didn't start/i);
					expect(receipts("follow-up")).toHaveLength(spokenStop.onset ? 1 : 0);
					live();

					noise();
					transcript(" " + apple);
					request("fresh");
					if (!acts) {
						await review();
						expect(element("intent").textContent).toBe(apple);
						element("allow").click();
					}
					await until(() => inputs.length === 1, "fresh request dispatches");
					expect(plans.map(({ task }) => task)).toEqual([pear, apple]);
					expect(inputs.map(({ x }) => x)).toEqual([750]);
					element("stop").click();
					return;
				}
				if (spokenStop === "callOffCard" || spokenStop === "callOffPlanning") {
					const planning = spokenStop === "callOffPlanning";
					const cancellation = "Cancelled. Wait for a new request.";
					const cancelled = () =>
						element("label").textContent === "Cancelled · Listening";
					const onset = () => {
						voice(8);
						voice(4, 0.1);
					};
					const card = () =>
						until(() => !element("review").hidden, "card", 3000);
					/** Nothing of the called-off request is left to act on. */
					const gone = async (id: string, planned: number) => {
						expect(element("review").hidden).toBe(true);
						element("allow").click();
						request(id);
						await until(() => receipts(id).length > 0, `late ${id}`);
						expect(receipts(id)).toEqual([cancellation]);
						await Bun.sleep(300);
						expect(plans).toHaveLength(planned);
					};
					if (planning) {
						await until(() => plans.length === 1, "plan held");
						transcript(" Nevermind.");
						// The live model asks for it too, with no onset for a new turn.
						request("itself");
						await until(cancelled, "cancelled while planning", 3000);
						oldPlan.resolve();
						await Bun.sleep(300);
						expect(receipts("itself")).toEqual([]);
						expect(receipts("pear")).toEqual([cancellation]);
						await gone("late", 1);
						expect(calls("approve")).toBe(0);
						expect(inputs).toHaveLength(0);
						onset();
						transcript(" " + apple);
						request("fresh");
						await card();
						element("allow").click();
						await until(() => inputs.length === 1, "fresh approval");
						expect(inputs.map(({ x }) => x)).toEqual([750]);
						element("stop").click();
						return;
					}
					await until(() => plans.length === 1, "pear plan");
					oldPlan.resolve();
					await card();
					// Words that mention a call-off, negate it or only begin like one.
					for (const kept of [
						["Type “", "never mind", "” into the filter."],
						["Please don't", " never mind."],
						["Never mind", " the music."],
						["Did they say never mind?"],
					]) {
						for (const part of kept) transcript(part);
						await sentenceOver();
						expect(element("review").hidden).toBe(false);
					}
					let sent = 0;
					for (const [index, off] of [
						["Nevermind."],
						["never mind"],
						["Never", " mind."],
						["Okay, never mind."],
						["Hey Tedi, wait."],
						["Vergiss es."],
						["Nicht jetzt."],
					].entries()) {
						if (index) {
							onset();
							transcript(" " + pear);
							request(`pear${index}`);
							await card();
						}
						const planned = plans.length;
						const approved = calls("approve");
						// Quiet words give the microphone no onset of their own.
						if (index % 2) onset();
						for (const part of off) transcript(" " + part);
						// Allow right after the words, before the sentence is over.
						await Bun.sleep(40);
						element("allow").click();
						await Bun.sleep(100);
						expect(calls("approve")).toBe(approved);
						await until(cancelled, `cancelled by ${off}`, 3000);
						await gone(`late${index}`, planned);
						expect(calls("approve")).toBe(approved);
						expect(inputs).toHaveLength(sent);
						expect(calls("end")).toBe(0);
						onset();
						transcript(" " + apple);
						request(`apple${index}`);
						await card();
						expect(element("intent").textContent).toBe(apple);
						element("allow").click();
						sent++;
						await until(() => inputs.length === sent, "fresh approval");
						expect(inputs.at(-1)?.x).toBe(750);
						await until(
							() => receipts(`apple${index}`).length > 0,
							"fresh reply",
						);
					}
					element("stop").click();
					return;
				}
				if (spokenStop === "pendingAutomatic") {
					await until(
						() => plans.length === 1,
						"automatic planner response pending",
					);
					transcript(" Stop.");
					oldPlan.resolve();
					await Bun.sleep(650);
					live();
					expect(element("review").hidden).toBe(true);
					expect(calls("approve")).toBe(0);
					expect(inputs).toHaveLength(0);
					await until(stopped, "Stop while automatic response was pending");
					assertShutdown();
					return;
				}
				const gap =
					typeof spokenStop === "number"
						? spokenStop
						: spokenStop === "sound"
							? 2000
							: 600;
				if (spokenStop === "followUp") noise();
				const afterRequest = Bun.sleep(gap);
				// An ordinary request does not wait for the sentence to end.
				await until(
					() => plans.length === 1,
					"live delegated plan",
					spokenStop === "followUp" ? 600 : undefined,
				);
				oldPlan.resolve();
				await until(() => !element("review").hidden, "pear review");
				const sound =
					spokenStop === "sound"
						? setInterval(() => audio(0.1), 64)
						: undefined;
				await afterRequest;
				if (spokenStop === "pendingAllow" || spokenStop === "splitHandoff") {
					if (spokenStop === "pendingAllow") {
						transcript(" Stop.");
						element("allow").click();
					} else {
						voice(4, 0.1);
						transcript(" St");
						request("split");
						await Bun.sleep(300);
						transcript("op.");
					}
					await Bun.sleep(80);
					live();
					expect(plans).toHaveLength(1);
					expect(calls("approve")).toBe(0);
					expect(inputs).toHaveLength(0);
					await until(stopped, "spoken Stop wins the pending input race");
					expect(plans).toHaveLength(1);
					assertShutdown();
					return;
				}
				if (spokenStop === "followUp") {
					voice(4, 0.1);
					transcript(followUp);
					request("plum");
					await until(() => plans.length >= 2, "ordinary live follow-up");
					expect(plans[1]?.task).toBe(combined);
					live();
					element("stop").click();
					expect(inputs).toHaveLength(0);
					return;
				}
				if (spokenStop === "noOnset") {
					for (const other of [
						["Type “", "stop", "” into the filter."],
						["Please don't ", "stop."],
						["“", "Stop.", "”"],
						["Did you see the game last night?"],
						["Stop", " watching"],
					]) {
						for (const part of other) transcript(part);
						await sentenceOver();
						live();
						expect(element("review").hidden).toBe(false);
					}
					// A pause, with a new speech onset after it, inside a sentence.
					for (const [first, rest] of [
						["Please don't", " stop."],
						["Type the word", " stop."],
						["Stop", " watching"],
						["Stop", " the music"],
						["Could you stop", " the music?"],
					] as const) {
						transcript(first);
						await sentenceOver();
						live();
						noise();
						transcript(rest);
						await sentenceOver();
						live();
					}
					transcript(" Stop.");
				} else if (spokenStop === "beforeEnd" || spokenStop === "afterEnd") {
					voice(4, 0.1);
					if (spokenStop === "afterEnd") voice(8);
					transcript(" Stop.");
					if (spokenStop === "beforeEnd") voice(8);
				} else {
					transcript(
						spokenStop === 1100
							? "Please stop!"
							: spokenStop === "politeQuestion"
								? " Could you stop?"
								: spokenStop === "dashPlease"
									? " Stop — please."
									: " Stop.",
					);
				}
				try {
					await Bun.sleep(40);
					// Not while the sentence may still go on.
					live();
					if (spokenStop === 600)
						deliver("session.output_transcript.delta", { delta: "All right." });
					if (spokenStop === "sound") request("delayed");
					if (spokenStop === "mute") element("mute").click();
					if (spokenStop === "idle")
						rendererEvents.emit("mac-assist:live-ended", {}, "idle", "Idle");
					if (spokenStop === "mute" || spokenStop === "idle")
						expect(stopped()).toBe(true);
					else
						await until(
							stopped,
							"spoken Stop ends the session",
							spokenStop === "sound" ? 3400 : 1600,
						);
				} finally {
					clearInterval(sound);
				}
				assertShutdown();
				element("allow").click();
				element("task").click();
				request("late-stop");
				transcript(" Then choose the plum");
				request("plum");
				await sentenceOver();
				expect(plans).toHaveLength(1);
				expect(calls("approve")).toBe(0);
				expect(inputs).toHaveLength(0);
				expect(calls("end")).toBe(1);
				if (spokenStop !== "noOnset") return;
				// A new session starts with nothing of the stopped one.
				rendererEvents.removeAllListeners();
				browser.document.open();
				browser.document.write(page);
				browser.document.close();
				processor.onaudioprocess = null;
				await import(`./mac-assist-ui.ts?again-${run}`);
				await until(
					() => !element("start").hasAttribute("disabled"),
					"same panel ready",
				);
				activateFixture(42);
				const again =
					browser.document.querySelector<
						InstanceType<typeof browser.HTMLSelectElement>
					>("#model")!;
				fixtureModel = again.value;
				again.value = "";
				Object.assign(element("resource"), { value: "fixture" });
				element("start").click();
				await until(
					() => processor.onaudioprocess !== null,
					"second live session",
				);
				transcript(apple);
				request("apple");
				await until(() => plans.length === 2, "second session plans");
				expect(plans[1]).toMatchObject({ task: apple, steps: [] });
				return;
			}
			voice(1, 0.1);
			voice(8);
			transcript(pear);
			deliver("session.delegation.created", {
				delegation: { id: "wrong", target: "responses" },
			});
			await Bun.sleep(0);
			expect(plans).toHaveLength(0);
			deliver("session.delegation.created", {
				delegation: { id: "pear", target: "client" },
				offset_ms: 250,
			});
			await until(() => plans.length === 1, "live delegated plan");

			deliver("session.input_transcript.delta", {
				delta: " please",
				start_ms: 300,
			});
			deliver("session.delegation.created", { delegation: { id: "late" } });
			await Bun.sleep(0);
			expect(plans[0]?.signal?.aborted).toBe(false);

			const reply = { delta: "Choosing it.", start_ms: 400, end_ms: 600 };
			deliver("session.output_transcript.delta", reply);
			audio(0.1);
			deliver("session.input_transcript.delta", { delta: "..." });
			await Bun.sleep(0);
			expect(plans[0]?.signal?.aborted).toBe(false);
			deliver("session.input_transcript.delta", {
				delta: apple,
				start_ms: 700,
				end_ms: 1500,
			});
			await until(
				() =>
					element("label").textContent?.includes("I heard more speech") ===
					true,
				"new speech interrupts live plan",
			);
			// The first reply is still read, for whether it was a lesson.
			expect(plans[0]?.signal?.aborted).toBe(false);
			oldPlan.resolve();
			// The rest of the old reply is not an answer to the new words.
			deliver("session.output_transcript.delta", {
				delta: " One moment.",
				start_ms: 900,
				end_ms: 1100,
			});
			await Bun.sleep(0);
			expect(element("caption").textContent).not.toContain("One moment");
			deliver("session.output_transcript.delta", {
				delta: "Which apple?",
				start_ms: 2500,
				end_ms: 2800,
			});
			await until(
				() =>
					element("caption").textContent ===
					"Live voice didn't send a request to Control Mac. Which apple?",
				"live voice explains why no action ran",
			);
			await until(
				() =>
					log.mock.calls
						.flat()
						.includes("Control Mac event: live-reply-without-delegation"),
				"missing delegation logged",
			);
			expect(log.mock.calls.flat()).toContain(
				"Control Mac event: speech-onset",
			);
			expect(log.mock.calls.flat().join(" ")).not.toContain("Which apple?");
			expect(plans).toHaveLength(1);
			expect(inputs).toHaveLength(0);
			return;
		}

		if (mode === "typedCorrection") {
			await say(started(1), words("final", 1, apple));
			await until(
				() => !element("review").hidden,
				"first step ready for review",
			);
			element("allow").click();
			await until(
				() => inputs.length === 1 && !element("review").hidden,
				"second step ready for review",
			);
			const field =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLInputElement>
				>("#correction")!;
			const key = (type: "keydown" | "keyup", key: string) =>
				field.dispatchEvent(
					new browser.KeyboardEvent(type, { key, bubbles: true }),
				);
			const open = async () => {
				shortcuts.get("Alt+Shift+Return")!();
				await until(() => !field.hidden, "keyboard opens correction");
				expect(browser.document.activeElement).toBe(field);
			};
			const approved = calls("approve");
			const cancelled = calls("cancel-actions");
			const hasDraft = () => element("revise").hasAttribute("data-draft");
			// Switching apps: the window loses the keyboard with text unsent.
			const switchApps = async (text: string) => {
				await open();
				field.value = text;
				panel.blur();
				browser.dispatchEvent(new browser.Event("blur"));
				await until(() => field.hidden, "switching apps closes the field");
				await Bun.sleep(0);
			};
			const planned = plans.length;
			await switchApps("Choose the ki wi");
			expect(hasDraft()).toBe(true);
			expect(element("revise").getAttribute("aria-label")).toBe(
				"Open unsent correction",
			);
			expect(panel.isFocused()).toBe(false);
			expect(calls("cancel-actions")).toBe(cancelled);
			expect(plans).toHaveLength(planned);
			expect(element("review").hidden).toBe(false);
			await open();
			expect(field.value).toBe("Choose the ki wi");
			key("keydown", "Escape");
			key("keyup", "Escape");
			await until(() => !panel.isFocused(), "Escape discards the kept text");
			expect(hasDraft()).toBe(false);
			await open();
			field.value = "Draft to discard";
			inputMonitor.write("escape\n");
			await Bun.sleep(0);
			key("keydown", "Escape");
			key("keyup", "Escape");
			await until(() => !panel.isFocused(), "Escape returns focus");
			expect(calls("cancel-actions")).toBe(cancelled);
			expect(element("review").hidden).toBe(false);
			await open();
			expect(field.value).toBe("");
			field.value = lime;
			key("keydown", "Enter");
			expect(calls("cancel-actions")).toBe(cancelled + 1);
			expect(panel.isFocused()).toBe(true);
			key("keyup", "Enter");
			await until(
				() =>
					!element("review").hidden && element("intent").textContent === lime,
				"correction review",
			);
			expect(plans.at(-1)?.task).toBe(lime);
			expect(plans.at(-1)?.steps.join("\n")).toContain("Selected.");
			expect(calls("approve")).toBe(approved);
			expect(inputs).toMatchObject([{ action: "click", x: 750 }]);
			element("allow").click();
			await until(
				() => element("caption").textContent === "The lime is selected.",
				"correction completes",
			);
			expect(inputs).toMatchObject([{ x: 750 }, { x: 300 }]);
			expect(microphone.enabled).toBe(true);
			await switchApps("Text for the finished request");
			expect(hasDraft()).toBe(true);
			// The correction reset the recognizer; a quiet frame starts its successor.
			const old = recognizer;
			audio();
			await until(() => recognizer !== old, "speech starts again");
			await say(started(2), words("final", 2, apple));
			await until(() => !hasDraft(), "a new request drops the kept text");
			element("mute").click();
			await open();
			field.value = plum;
			key("keydown", "Enter");
			key("keyup", "Enter");
			await until(() => plans.at(-1)?.task === plum, "typed plan while muted");
			expect(microphone.enabled).toBe(false);
			expect(track.stop).not.toHaveBeenCalled();
			expect(microphone.stop).not.toHaveBeenCalled();
			await switchApps("Text before Stop");
			expect(hasDraft()).toBe(true);
			element("stop").click();
			expect(hasDraft()).toBe(false);
			expect(field.value).toBe("");
			return;
		}

		if (mode === "backgroundJob" || mode === "foregroundJob") {
			const background = mode === "backgroundJob";
			const posted = (agentJobs = []) as string[];
			let utterance = 0;
			const speak = async (text: string) => {
				utterance++;
				await say(started(utterance));
				await Bun.sleep(40);
				await say(words("final", utterance, text));
			};
			expect(ipc.mock.calls).toContainEqual([
				"mac-assist:share",
				expect.objectContaining({ background }),
			]);
			for (const [said, request] of [
				["What is Codex doing?", "status"],
				["Stop Codex", "stop"],
				["Hey Tedix, is Codex finished yet?", "status"],
				["Actually, cancel Codex!", "stop"],
				// No agent is named: the job handed over from here is meant.
				["How is the job going?", "status"],
				["Stoppe den Auftrag.", "stop"],
				// Politely said, or with "so" before it.
				["Stop Codex, please.", "stop"],
				["What is Codex doing, please?", "status"],
				["Could you stop Codex?", "stop"],
				["Okay, so stop Codex", "stop"],
				["So, how is Codex getting on?", "status"],
				["Stopp Codex, bitte.", "stop"],
				["Was macht Codex, bitte?", "status"],
				["Kannst du Codex bitte stoppen?", "stop"],
				["Könntest du den Auftrag abbrechen?", "stop"],
				["Abort Codex", "stop"],
				["Brich den Auftrag ab", "stop"],
				// Names nothing to work on, so nothing is posted or planned.
				["Codex, scratch that", "nothing"],
				["Codex abbrechen", "stop"],
				["Stop what Codex is doing", "stop"],
				["Cancel what Codex is doing", "stop"],
				// The job or the screen: asked, and nothing is sent to either.
				["Kill Codex", "which"],
				["What's Codex up to?", "which"],
				["Was treibt Codex?", "which"],
			] as const) {
				handedJobs = 1;
				agentAnswer = `Answer ${posted.length + 1}`;
				const expected = [...posted, request];
				await speak(said);
				await until(
					() => element("caption").textContent === agentAnswer,
					`answer to ${said}`,
				);
				expect(posted).toEqual(expected);
			}
			await Bun.sleep(400);
			expect(plans).toHaveLength(0);
			expect(calls("approve")).toBe(0);
			expect(element("review").hidden).toBe(true);
			expect(inputs).toHaveLength(0);
			// What is to go on asks for nothing.
			const kept = posted.length;
			for (const said of [
				"Don't stop Codex, please",
				"Could you not stop Codex?",
				"Kannst du Codex nicht stoppen?",
			]) {
				await speak(said);
				await Bun.sleep(400);
				expect(plans).toHaveLength(0);
			}
			expect(posted).toHaveLength(kept);
			// An unnamed request without a job, an ordinary task, and what is
			// quoted still go to the planner. So does starting a job while the
			// pointer is kept in place.
			handedJobs = 0;
			if (!background) {
				const expected = [...posted, "start"];
				await speak("Ask Codex to delete the apple file, please.");
				await until(() => posted.length === expected.length, "job posted");
				expect(posted).toEqual(expected);
				await Bun.sleep(400);
				expect(plans).toHaveLength(0);
			}
			const asked = posted.length;
			for (const said of [
				...(background ? ["Ask Codex to delete the apple file"] : []),
				"Stop the job, please.",
				"Stop the music",
				'Write "stop Codex, please"',
			]) {
				const before = plans.length;
				await speak(said);
				await until(() => plans.length > before, `planned: ${said}`, 6000);
				expect(plans.at(-1)?.task).toContain(said);
				await until(
					() => element("label").textContent !== "Working",
					"task settled",
				);
				await speak("never mind");
				await Bun.sleep(400);
			}
			expect(posted).toHaveLength(asked);
			element("stop").click();
			return;
		}

		if (mode.startsWith("lesson")) {
			let utterance = 0;
			/** A correction reset the recognizer. */
			let deaf: typeof recognizer | undefined;
			const beginSpeech = async () => {
				if (deaf) {
					const old = deaf;
					deaf = undefined;
					audio();
					await until(() => recognizer !== old, "speech starts again");
					utterance = 0;
				}
				const id = ++utterance;
				await say(started(id));
				return (text: string) => say(words("final", id, text));
			};
			const speak = async (text: string) => {
				const end = await beginSpeech();
				await Bun.sleep(40);
				await end(text);
			};
			const pointedAt = (count: number) =>
				until(
					() => plans.length === count && !element("lesson").hidden,
					`step ${count} shown`,
				);
			const untouched = () => {
				expect(inputs).toHaveLength(0);
				expect(calls("approve")).toBe(0);
				expect(element("review").hidden).toBe(true);
			};
			if (mode.startsWith("lessonStopReceipt")) {
				const server = jobServer!;
				const title = "sort the spare icons";
				const finished = mode === "lessonStopReceiptFinished";
				const unconfirmed = mode === "lessonStopReceiptUnconfirmed";
				const stopped = mode === "lessonStopReceiptStopped";
				const who = unconfirmed ? "Tedi" : "Codex";
				const de = language === "de-DE";
				const jobState = () => server.handoff!.jobs()[0]?.state;
				await speak(`Ask ${who} to ${title}`);
				await until(
					() => server.created.length === 1 && jobState() === "running",
					"job posted and running",
				);
				if (finished) server.finish(title, "succeeded");
				if (unconfirmed || stopped) {
					const release = server.hold(title);
					await speak(de ? `Stopp ${who}, bitte.` : `Could you stop ${who}?`);
					await until(() => server.asked.length === 1, "explicit job Stop");
					release(unconfirmed);
					await until(
						() =>
							element("caption").textContent?.includes(
								de
									? unconfirmed
										? "möglicherweise nicht"
										: "wird angehalten"
									: unconfirmed
										? "may not have been stopped"
										: "Stopping",
							) === true,
						"explicit job Stop answered",
					);
					if (stopped) server.finish(title, "cancelled");
				}
				if (finished || stopped)
					await until(
						() => jobState() === (finished ? "done" : "stopped"),
						"terminal job state observed",
					);
				const asked = [...server.asked];
				if (unconfirmed) await speak("Please stop.");
				else element("stop").click();
				await until(() => calls("end") === 1, "session Stop");
				await reopenEndedPanel();
				const result = element("last-result").textContent ?? "";
				const advice = de ? "Stoppe den Auftrag" : "Stop the job";
				const continuing = de
					? "läuft möglicherweise weiter"
					: "may still be running";
				expect(result).toContain(de ? "Gestoppt" : "Stopped");
				expect(result.split(advice)).toHaveLength(finished || stopped ? 1 : 2);
				expect(result.includes(continuing)).toBe(!finished && !stopped);
				expect(server.asked).toEqual(asked);
				expect(server.calls).not.toContain("workItems/cancel");
				expect(jobState()).toBe(
					finished ? "done" : stopped ? "stopped" : "running",
				);
				expect(plans).toHaveLength(0);
				untouched();
				return;
			}
			const lesson = "How do I choose the apple?";
			/** Nothing was sent or asked for a while. */
			const quiet = async (ms = 400) => {
				await Bun.sleep(ms);
				untouched();
			};
			const shown = () =>
				until(() => !element("lesson").hidden, "lesson step shown", 6000);
			const neverMind = async () => {
				await speak("never mind");
				await until(
					() => element("label").textContent === "Cancelled · Listening",
					"lesson cancelled",
				);
			};
			/** With cards the request is asked about; without them it runs. */
			const carriedOut = async (task: string) => {
				await until(
					() => (acts ? inputs.length === 1 : !element("review").hidden),
					"ordinary request carried out",
					6000,
				);
				expect(plans.at(-1)?.task).toBe(task);
			};
			if (mode === "lessonInkFocus") {
				await speak(lesson);
				await pointedAt(1);
				const beforeInk = [...restored];
				const clickLesson = (id: "draw" | "next") => {
					const prior = `${frontPid} ${frontWindow}`;
					frontPid = process.pid;
					frontMonitor.write(`${frontPid} ${prior}\n`);
					panel.focus();
					element(id).click();
				};
				const handedBack = async (count: number, label: string) => {
					await until(() => frontPid === 42 && !panel.isFocused(), label);
					expect(restored).toEqual([...beforeInk, ...Array(count).fill(30)]);
				};
				clickLesson("draw");
				await handedBack(1, "Draw returned focus");
				inputMonitor.write("click 800 500\ninput\n");
				replaced = true;
				await quiet(1200);
				expect(element("lesson").hidden).toBe(false);
				// The front-app event can precede delivery of the last obscured frames.
				frameLag = 3000;
				clickLesson("draw");
				await handedBack(2, "Clear drawing returned focus");
				await quiet(1000);
				expect(element("lesson").hidden).toBe(false);
				expect(plans).toHaveLength(1);
				replaced = false;
				frameLag = 0;
				await quiet(1000);
				expect(plans).toHaveLength(1);
				// Real input in the target still asks the planner to check the step.
				inputMonitor.write("click 800 500\n");
				await pointedAt(2);
				untouched();
				// A panel click can activate Tedix even with the ink already clear.
				clickLesson("next");
				await handedBack(3, "Next step returned focus");
				await pointedAt(3);
				untouched();
				element("stop").click();
				return;
			}
			if (mode === "lessonDrawn") {
				const standing = () => overlays.filter((one) => !one.isDestroyed());
				const onScreen = () =>
					standing().flatMap((one) => one.painted.at(-1) ?? []);
				const drawn = (id: string) =>
					until(() => onScreen().join() === id, `${id} drawn`, 6000);
				await speak(lesson);
				await pointedAt(1);
				await drawn("plan-1");
				// On the chosen display, at the picture's place scaled to it.
				const panelOf = standing().find((one) =>
					one.painted.at(-1)?.includes("plan-1"),
				)!;
				expect(panelOf.getBounds()).toMatchObject(side);
				const [, x, y] = /<rect [^>]*?x=\\"([\d.]+)\\" y=\\"([\d.]+)/.exec(
					panelOf.markup,
				)!;
				expect(Math.abs(Number(x) - side.width / 2)).toBeLessThan(3);
				expect(Math.abs(Number(y) - side.height / 4)).toBeLessThan(3);
				// A newer picture replaces the one drawn on.
				element("next").click();
				await pointedAt(2);
				await drawn("plan-2");
				// Cancelling takes them away.
				await neverMind();
				await until(() => onScreen().length === 0, "model drawings cleared");
				// The last reply's drawing is the answer and stays. Earlier ones are gone.
				await speak(lesson);
				await pointedAt(3);
				await drawn("plan-3");
				lessonDone = true;
				element("next").click();
				await until(() => element("lesson").hidden, "lesson ended", 6000);
				await drawn("plan-4");
				// Closing the session takes it away.
				element("stop").click();
				await until(() => standing().length === 0, "drawings gone", 6000);
				untouched();
				return;
			}
			if (mode.startsWith("lessonCaptionStop")) {
				const posted = (agentJobs = []) as string[];
				const how = mode.slice("lessonCaptionStop".length) as CaptionEnd;
				const note = () =>
					element("stop-note").hidden
						? ""
						: element("stop-note").querySelector("span")!.textContent;
				const failed = (job: string) =>
					`Codex may not have been stopped: ${job}\nThe request was refused.`;
				const answer = (job: string, confirmed?: true) =>
					confirmed
						? {
								text: "Stopping Codex.",
								stops: { failed: [], stopped: [job] },
							}
						: {
								text: failed(job),
								stops: {
									failed: [{ job, text: failed(job) }],
									stopped: [],
								},
							};
				const typed = async (text: string) => {
					const field =
						browser.document.querySelector<
							InstanceType<typeof browser.HTMLInputElement>
						>("#correction")!;
					element("revise").click();
					await until(() => !field.hidden, "correction opens");
					field.value = text;
					for (const type of ["keydown", "keyup"])
						field.dispatchEvent(
							new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
						);
					await until(() => field.hidden, "correction sent");
					await Bun.sleep(50);
				};
				/** A stop answered at once, with no task or watch: the caption tells. */
				const stop = async (job: string, confirmed?: true, say = speak) => {
					const answered = answer(job, confirmed);
					agentStop = Promise.resolve(answered);
					await say("Stop Codex");
					await until(
						() => element("caption").textContent === answered.text,
						`${job}: told in the caption`,
					);
					agentStop = undefined;
				};
				/** A stop whose answer comes when the replay gives it. */
				const stopOut = async () => {
					const held = Promise.withResolvers<ReturnType<typeof answer>>();
					agentStop = held.promise;
					const before = posted.length;
					await speak("Stop Codex");
					await until(() => posted.length === before + 1, "stop sent");
					agentStop = undefined;
					await speak("What is Codex doing?");
					await until(
						() => element("caption").textContent === agentAnswer,
						"status answered",
					);
					return async (job: string, confirmed?: true) => {
						held.resolve(answer(job, confirmed));
						await Bun.sleep(100);
					};
				};
				const end = async () => {
					if (how === "Stopped") element("stop").click();
					else if (how === "Picture")
						rendererEvents.emit("mac-assist:picture", {}, undefined);
					else if (how === "Microphone") {
						Object.assign(Reflect.get(globalThis, "macVoice"), {
							pcm: () => Promise.reject(Error("gone")),
						});
						audio();
					} else microphone.dispatchEvent(new Event("ended"));
					await until(() => calls("end") === 1, "session ended");
					await Bun.sleep(100);
				};
				let shown: string;
				let asked: number;
				if (how === "Jobs") {
					// Three refused on time, one of them then stopped by a retry.
					await stop("one");
					await stop("two");
					await stop("three");
					await stop("one", true);
					expect(note()).toBe("");
					const retried = await stopOut();
					const other = await stopOut();
					await end();
					expect(note()).toBe(`${failed("two")}\n${failed("three")}`);
					asked = posted.length;
					await retried("two", true);
					expect(note()).toBe(failed("three"));
					await other("four");
					shown = `${failed("three")}\n${failed("four")}`;
				} else {
					await stop("one", undefined, how === "Typed" ? typed : speak);
					expect(note()).toBe("");
					asked = posted.length;
					await end();
					shown = how === "Stopped" ? "" : failed("one");
				}
				expect(note()).toBe(shown);
				await Bun.sleep(600);
				expect(note()).toBe(shown);
				expect(posted).toHaveLength(asked);
				expect(calls("share")).toBe(1);
				expect(calls("end")).toBe(1);
				expect(plans).toHaveLength(0);
				untouched();
				return;
			}
			if (mode.startsWith("lessonVoiceEnd")) {
				const posted = (agentJobs = []) as string[];
				const muted = mode.endsWith("Muted");
				const how = mode.slice("lessonVoiceEnd".length).replace("Muted", "");
				const note = () =>
					element("stop-note").hidden
						? ""
						: element("stop-note").querySelector("span")!.textContent;
				const failed = (job: string) =>
					`Codex may not have been stopped: ${job}\nThe request was refused.`;
				/** Says "Stop Codex" and then other words, its answer held back. */
				const stopOut = async () => {
					const held = Promise.withResolvers<{
						text: string;
						stops?: StopOutcome;
					}>();
					agentStop = held.promise;
					const before = posted.length;
					await speak("Stop Codex");
					await until(() => posted.length === before + 1, "stop sent");
					agentStop = undefined;
					await speak("What is Codex doing?");
					await until(
						() => element("caption").textContent === agentAnswer,
						"status answered",
					);
					return async (job: string, confirmed?: true) => {
						const text = failed(job);
						held.resolve(
							confirmed
								? {
										text: "Stopping Codex.",
										stops: { failed: [], stopped: [job] },
									}
								: { text, stops: { failed: [{ job, text }], stopped: [] } },
						);
						await Bun.sleep(100);
					};
				};
				const refused = await stopOut();
				await refused("the first");
				expect(note()).toBe(failed("the first"));
				if (how === "Dismissed") {
					element("stop-note").querySelector("button")!.click();
					expect(note()).toBe("");
				}
				const late = await stopOut();
				if (muted) element("mute").click();
				const asked = posted.length;
				if (how === "Stopped") element("stop").click();
				else if (how === "Picture")
					rendererEvents.emit("mac-assist:picture", {}, undefined);
				else if (how === "Microphone") {
					Object.assign(Reflect.get(globalThis, "macVoice"), {
						pcm: () => Promise.reject(Error("gone")),
					});
					// A muted microphone sends nothing to the recognizer.
					if (muted) element("mute").click();
					audio();
				} else microphone.dispatchEvent(new Event("ended"));
				await until(() => calls("end") === 1, "session ended");
				await Bun.sleep(100);
				const shown =
					how === "Stopped" || how === "Dismissed" ? "" : failed("the first");
				expect(note()).toBe(shown);
				if (how === "Retried") {
					// The retry of the first job is confirmed after sharing ended.
					await late("the first", true);
					expect(note()).toBe("");
					expect(posted).toHaveLength(asked);
					expect(calls("share")).toBe(1);
					untouched();
					return;
				}
				await late("the second");
				expect(note()).toBe(
					how === "Stopped"
						? ""
						: [shown, failed("the second")].filter(Boolean).join("\n"),
				);
				if (how !== "Stopped") {
					expect(element("status").textContent).toBe(
						how === "Picture"
							? "Screen sharing ended."
							: how === "Microphone"
								? "Microphone connection interrupted."
								: "Sharing ended. Reopen Control Mac to start again.",
					);
					// The stylesheet hides the line behind any other open section.
					expect(
						[...browser.document.querySelectorAll("section:not([hidden])")].map(
							(section) => section.id,
						),
					).toEqual(["setup"]);
					element("stop-note").querySelector("button")!.click();
					expect(note()).toBe("");
				}
				expect(posted).toHaveLength(asked);
				expect(calls("share")).toBe(1);
				expect(calls("end")).toBe(1);
				expect(plans).toHaveLength(0);
				untouched();
				return;
			}
			if (mode === "lessonPending") {
				for (const words of [
					["next"],
					["no, the other one"],
					["næsta, takk"],
					["open downloads"],
					["次へ", "a noise, then siguiente"],
				]) {
					const held = (holdLesson = Promise.withResolvers<void>());
					const before = plans.length;
					await speak(lesson);
					await until(() => plans.length === before + 1, "first plan held");
					for (const said of words) await speak(said);
					await quiet();
					// Nothing else is planned until the first reply is in.
					expect(plans).toHaveLength(before + 1);
					holdLesson = undefined;
					held.resolve();
					await shown();
					await quiet();
					for (const { task } of plans.slice(before))
						expect(task).toStartWith(lesson);
					expect(plans.at(-1)?.task).toContain(words.at(-1)!);
					await neverMind();
				}
				// A command behind more words takes nothing from an undeclared lesson.
				const reply = (holdLesson = Promise.withResolvers<void>());
				const asked = plans.length;
				await speak(lesson);
				await until(() => plans.length === asked + 1, "first plan held");
				await speak("next");
				await speak("What is Codex doing?");
				await quiet(100);
				holdLesson = undefined;
				reply.resolve();
				await shown();
				await quiet();
				expect(element("caption").textContent).not.toContain("didn't run");
				for (const { task } of plans.slice(asked))
					expect(task).toStartWith(lesson);
				await neverMind();
				// Their own way out does not wait for the reply.
				holdLesson = Promise.withResolvers<void>();
				await speak(lesson);
				await quiet(100);
				await neverMind();
				holdLesson.resolve();
				holdLesson = undefined;
				// A task that is no lesson is still corrected, once its reply is in.
				const pear = "Click the pear";
				await speak(pear);
				await speak("no, click the apple");
				await carriedOut("no, click the apple");
				element("stop").click();
				return;
			}
			/** A later request, on its own or with what got no answer before it. */
			const heard = (words: string, before?: string) => {
				const task = plans.at(-1)!.task;
				if (!before) return expect(task).toBe(words);
				expect(task).toStartWith(before);
				expect(task).toContain(words);
			};
			const ran = async (words: string, before?: string) => {
				const at = performance.now();
				await until(
					() => (acts ? inputs.length === 1 : !element("review").hidden),
					"ordinary request carried out",
					6000,
				);
				heard(words, before);
				return performance.now() - at;
			};
			const pear = "Click the pear";
			if (mode === "lessonFailed") {
				const failed = async () => {
					const before = calls("done");
					planFails = true;
					await speak(lesson);
					await until(() => calls("done") > before, "first plan failed");
				};
				// After the failure was reported.
				for (const said of [
					["next"],
					["næsta, takk"],
					["no, the other one"],
					["open downloads"],
					["次へ", "a noise, then siguiente"],
				]) {
					await failed();
					await quiet(100);
					for (const words of said) await speak(words);
					await shown();
					await quiet();
					heard(said.at(-1)!, lesson);
					await neverMind();
				}
				// While the reply that then fails is still out.
				for (const said of ["next", "weiter"]) {
					const held = (holdLesson = Promise.withResolvers<void>());
					const before = plans.length;
					await speak(lesson);
					await until(() => plans.length === before + 1, "first plan held");
					await speak(said);
					await quiet(100);
					holdLesson = undefined;
					rejectHeld = true;
					held.resolve();
					await shown();
					await quiet();
					heard(said, lesson);
					await neverMind();
				}
				// Muted while it fails.
				await failed();
				element("mute").click();
				await quiet(100);
				element("mute").click();
				// Muting reset the recognizer; a quiet frame starts its successor.
				const muted = recognizer;
				audio();
				await until(() => recognizer !== muted, "speech starts again");
				utterance = 0;
				await speak("next");
				await shown();
				await quiet();
				heard("next", lesson);
				await neverMind();
				// Their way out ends it: the next request stands alone.
				await failed();
				await neverMind();
				await speak(apple);
				await ran(apple);
				element("stop").click();
				return;
			}
			const failedFirst = async (words: string) => {
				const before = calls("done");
				planFails = true;
				await speak(words);
				await until(() => calls("done") > before, "first plan failed");
			};
			const watchWords = "When the pear appears, click the pear";
			const jobWords = "Ask Codex to delete the apple file";
			const armWatch = async () => {
				appeared = false;
				await speak(watchWords);
				await until(() => !element("watch").hidden, "watching");
			};
			const seePear = async () => {
				appeared = true;
				await until(() => element("watch").hidden, "pear seen", 6000);
			};
			if (mode.startsWith("lessonUnanswered")) {
				const job = mode.startsWith("lessonUnansweredJob");
				// A job is held before the planner, whatever it would have answered.
				const ordinaryReply = !job && mode.endsWith("Action");
				const said = job ? jobWords : watchWords;
				const posted = (agentJobs = []) as string[];
				for (const interrupted of [false, true]) {
					const before = plans.length;
					appeared = false;
					if (interrupted) {
						slowCapture = 1500;
						await speak(lesson);
						await until(() => slowCapture === 0, "first capture in flight");
					} else await failedFirst(lesson);
					const asked = plans.length;
					const approved = calls("approve");
					await speak(said);
					await until(
						() =>
							plans.slice(before).some(({ task }) => task.includes(said)) ||
							posted.length > 0 ||
							!element("watch").hidden ||
							element("caption").textContent === heldText,
						"follow-up was handled",
						6000,
					);
					if (job) {
						// Past the slow capture: nothing is planned or done later.
						await Bun.sleep(1900);
						expect(inputs).toHaveLength(0);
						expect(calls("approve")).toBe(approved);
						expect(element("review").hidden).toBe(true);
						expect(plans).toHaveLength(asked);
						expect(posted).toEqual([]);
						// The request is kept: other words are still read with it.
						await speak("no, el otro");
						if (mode.endsWith("Action")) {
							// Should they read as a task, it is asked about as usual.
							await ran("no, el otro", lesson);
							if (!acts) {
								expect(inputs).toHaveLength(0);
								element("allow").click();
								await until(() => inputs.length === 1, "approved action");
							}
							await until(
								() =>
									element("caption").textContent === "The apple is selected.",
								"ordinary action complete",
							);
							inputs.length = 0;
						} else {
							await shown();
							await quiet();
							heard("no, el otro", lesson);
							await neverMind();
						}
					} else if (ordinaryReply) {
						expect(posted).toEqual([]);
						expect(element("watch").hidden).toBe(true);
						await ran(said, lesson);
						if (!acts) {
							expect(inputs).toHaveLength(0);
							element("allow").click();
							await until(() => inputs.length === 1, "approved action");
						}
						expect(inputs).toHaveLength(1);
						await until(
							() => element("caption").textContent === "The apple is selected.",
							"ordinary action complete",
						);
						inputs.length = 0;
					} else {
						await seePear();
						await quiet(1100);
						expect(posted).toEqual([]);
						await shown();
						heard(said, lesson);
						// A later correction still belongs to the lesson, in any language.
						await speak("no, el otro");
						await shown();
						await quiet();
						heard("no, el otro", lesson);
						if (interrupted) {
							lessonDone = true;
							element("next").click();
							await until(
								() => element("caption").textContent === "That was all.",
								"lesson complete",
							);
						} else await neverMind();
					}
					expect(posted).toEqual([]);
					expect(watchChecks).toBe(0);
				}
				if (!ordinaryReply) {
					// The same follow-up, asked on its own after resolution, works.
					if (job) {
						await speak(jobWords);
						await until(() => posted.length === 1, "ordinary job posted");
						expect(posted).toEqual(["start"]);
					} else {
						await armWatch();
						await seePear();
						await carriedOut("click the pear");
					}
				}
				element("stop").click();
				return;
			}
			if (mode === "lessonControls") {
				const posted = (agentJobs = []) as string[];
				const caption = (text: string) =>
					until(() => element("caption").textContent === text, text);
				for (const [interrupted, seen, off, status, stop] of [
					[
						false,
						false,
						"Tedix, stop watching.",
						"What is Codex doing?",
						"Stop Codex",
					],
					[
						true,
						false,
						"No, could you stop watching, please?",
						"How is Codex getting on?",
						"Cancel Codex",
					],
					[
						false,
						true,
						"Hey Tedix, hör auf zu warten, danke.",
						"Was macht Codex?",
						"Stoppe Codex",
					],
					[
						true,
						true,
						"Okay, cancel the watch, thank you.",
						"Is Codex done yet?",
						"No, stop Codex.",
					],
				] as const) {
					await armWatch();
					if (interrupted) {
						slowCapture = 1500;
						await speak(lesson);
						await until(() => slowCapture === 0, "first capture in flight");
					} else await failedFirst(lesson);
					// Seen already: its task waits for the lesson to end.
					if (seen) await seePear();
					const planned = plans.length;
					const checked = watchChecks;
					await speak(off);
					await caption("Stopped watching.");
					expect(element("watch").hidden).toBe(true);
					await speak(status);
					await until(() => posted.length === 1, "job asked after");
					await speak(stop);
					await until(() => posted.length === 2, "job stopped");
					appeared = true;
					await quiet(1100);
					expect(posted).toEqual(["status", "stop"]);
					// Only a lesson request still out may be planned, never these words.
					for (const { task } of plans.slice(planned))
						expect(task).toBe(lesson);
					if (!interrupted) expect(plans).toHaveLength(planned);
					expect(watchChecks).toBe(checked);
					const before = plans.length;
					// The lesson is still there, and the watch does not follow it.
					await speak("siguiente");
					await until(() => plans.length > before, "planned with the lesson");
					await shown();
					heard("siguiente", lesson);
					lessonDone = true;
					element("next").click();
					await caption("That was all.");
					await quiet(600);
					expect(plans.map(({ task }) => task)).not.toContain("click the pear");
					untouched();
					posted.length = 0;
				}
				// With no lesson open, the same kind of sentence ends the watch.
				for (const off of [
					"Stop watching, please.",
					"Kannst du bitte aufhören zu beobachten?",
				]) {
					await armWatch();
					const planned = plans.length;
					await speak(off);
					await caption("Stopped watching.");
					appeared = true;
					await quiet(1100);
					expect(plans).toHaveLength(planned);
				}
				untouched();
				element("stop").click();
				return;
			}
			if (mode === "lessonPriorWatch") {
				for (const end of ["cancel", "complete"] as const) {
					await armWatch();
					await failedFirst(lesson);
					await seePear();
					await quiet(600);
					const before = calls("done");
					planFails = true;
					await speak("no, el otro");
					await until(() => calls("done") > before, "joint plan failed again");
					await quiet(600);
					if (end === "cancel") {
						await neverMind();
						await quiet(600);
					} else {
						await speak("siguiente");
						await shown();
						await quiet();
						lessonDone = true;
						element("next").click();
						await carriedOut("click the pear");
					}
				}
				element("stop").click();
				return;
			}
			if (mode === "lessonPriorWatchStop") {
				await armWatch();
				await failedFirst(lesson);
				await seePear();
				element("stop").click();
				await quiet(1100);
				expect(plans.map(({ task }) => task)).toEqual([lesson]);
				return;
			}
			const field =
				browser.document.querySelector<
					InstanceType<typeof browser.HTMLInputElement>
				>("#correction")!;
			const key = (type: "keydown" | "keyup") =>
				field.dispatchEvent(
					new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
				);
			const openBox = async () => {
				element("revise").click();
				await until(() => !field.hidden, "correction opens");
			};
			const send = async (text: string) => {
				deaf = recognizer;
				field.value = text;
				key("keydown");
				key("keyup");
				await until(() => field.hidden, "correction sent");
				// The box is free again once the keyboard went back.
				await Bun.sleep(50);
			};
			const typed = async (text: string) => {
				await openBox();
				await send(text);
			};
			const says = (text: string) =>
				until(() => element("caption").textContent === text, text, 6000);
			if (mode === "lessonScreenHandoff") {
				const server = jobServer!;
				const title = "tidy the folder";
				for (const withJob of [false, true]) {
					if (withJob)
						await server.handoff!.start({
							do: "start",
							who: "Codex",
							job: title,
						});
					const before = server.calls.length;
					for (const deliver of [typed, speak])
						for (const text of [
							"Scroll Codex down",
							"Minimize Codex",
							"Codex minimieren",
							"Move the cursor",
							"Hide the cursor",
							"Close Claude",
							"Lower the shade",
							"Kill Claude",
						]) {
							inputs.length = 0;
							await deliver(text);
							await until(
								() => inputs.length > 0,
								`screen input for ${text}`,
								6000,
							);
							await says("The apple is selected.");
							expect(plans.at(-1)?.task).toBe(text);
							expect(inputs).toHaveLength(1);
							expect(server.calls).toHaveLength(before);
						}
				}
				const sent = inputs.length;
				const planned = plans.length;
				const before = server.calls.length;
				await typed("Kill Codex");
				await until(
					() =>
						element("caption").textContent?.startsWith(
							"Do you mean the job Codex has?",
						) === true,
					"job ambiguity",
					6000,
				);
				expect(server.calls).toHaveLength(before);
				const finish = server.hold(title);
				await speak("Stop what Codex is doing");
				await until(() => server.asked.length === 1, "one stop was sent", 6000);
				expect(server.stopped).toEqual([]);
				expect(inputs).toHaveLength(sent);
				expect(plans).toHaveLength(planned);
				finish(false);
				await until(() => server.stopped.length === 1, "stop was taken", 6000);
				await Bun.sleep(400);
				expect(server.asked).toEqual([title]);
				expect(server.stopped).toEqual([title]);
				expect(inputs).toHaveLength(sent);
				expect(plans).toHaveLength(planned);
				element("stop").click();
				return;
			}
			if (mode.startsWith("lessonQueued")) {
				const posted = (agentJobs = []) as string[];
				const done = "The requested steps are done.";
				const scopedResult =
					"I replaced the previous request. I couldn't apply an order to both requests. Result for the new request only:";
				const begin = async () => {
					plans.length = inputs.length = posted.length = 0;
					watchChecks = 0;
					const held = (holdLesson = Promise.withResolvers<void>());
					await speak(apple);
					await until(() => plans.length === 1, "first plan held");
					return () => {
						expect(inputs).toHaveLength(0);
						holdLesson = undefined;
						held.resolve();
					};
				};
				const click = async (index: number) => {
					if (!acts) {
						await until(
							() => !element("review").hidden,
							"review for next step",
						);
						expect(inputs).toHaveLength(index);
						element("allow").click();
					}
					await until(() => inputs.length > index, `step ${index + 1} sent`);
				};
				const complete = async (
					tasks: string[],
					targets: number[],
					replaced = false,
				) => {
					await until(
						() => plans.length > 1 || watchChecks > 0,
						"the follow-on was routed",
						6000,
					);
					expect(watchChecks).toBe(0);
					expect(plans[1]?.task).toBe(tasks[1]!);
					for (const index of targets.keys()) await click(index);
					await says(replaced ? `${scopedResult} ${done}` : done);
					await Bun.sleep(200);
					expect(inputs.map(({ x }) => x)).toEqual(targets);
					expect([...new Set(plans.map(({ task }) => task))]).toEqual([
						...new Set(tasks),
					]);
					expect(element("review").hidden).toBe(true);
				};
				if (mode.startsWith("lessonQueuedCallOff:")) {
					const [, input, sample] = mode.split(":");
					const [text, expected] =
						localCallOffCases[sample as keyof typeof localCallOffCases];
					const release = await begin();
					await (input === "typed" ? typed : speak)(text);
					release();
					const receipt =
						"I didn't start that. Say it again if you still want it.";
					const result = sample === "quoted" ? `${scopedResult} ${done}` : done;
					await until(
						() =>
							[receipt, result].includes(element("caption").textContent ?? ""),
						"call-off or task result",
					);
					if (expected === "drop") await quiet();
					expect({
						caption: element("caption").textContent,
						planned: [...new Set(plans.map(({ task }) => task))],
						clicks: inputs.length,
					}).toEqual({
						caption: expected === "drop" ? receipt : result,
						planned: expected === "plan" ? [apple, text] : [apple],
						clicks: expected === "drop" ? 0 : 1,
					});
					return;
				}
				if (mode === "lessonQueuedJobStarts") {
					const server = jobServer!;
					agentJobs = undefined;
					const next = "And then click the pear";
					for (const [deliver, text, title, who, alsoClick] of [
						[
							typed,
							"Tell Codex to review the appendix",
							"review the appendix",
							"Codex",
							false,
						],
						[
							speak,
							"And ask Claude Code to check the README",
							"check the README",
							"Claude Code",
							false,
						],
						[
							typed,
							"Und frag Claude Code noch, die Einleitung zu kürzen",
							"die Einleitung zu kürzen",
							"Claude Code",
							true,
						],
						[
							speak,
							"Frage Codex, die Fußnote zu prüfen",
							"die Fußnote zu prüfen",
							"Codex",
							false,
						],
						[
							typed,
							"Gib es an Codex: prüfe die Überschrift",
							"prüfe die Überschrift",
							"Codex",
							false,
						],
						[
							speak,
							"Übergib das an Claude Code: prüfe den Absatz",
							"prüfe den Absatz",
							"Claude Code",
							false,
						],
					] as const) {
						const before = server.created.length;
						const release = await begin();
						await deliver(text);
						if (alsoClick) await speak(next);
						release();
						await complete(
							alsoClick
								? [apple, `${apple}\nWhen that is finished: ${next}`]
								: [apple, apple],
							alsoClick ? [750, 250] : [750],
						);
						expect(server.created.slice(before)).toEqual([title]);
						expect(server.handoff!.jobs()).toContainEqual(
							expect.objectContaining({ title, who }),
						);
					}
					element("stop").click();
					return;
				}
				if (mode.startsWith("lessonQueuedPendingScope")) {
					const deliver = mode.endsWith("Typed") ? typed : speak;
					for (const [words, targets, replaced] of [
						["Can you squeeze the pear in too?", [250], true],
						[
							"Start with the pear, and only then choose the apple.",
							[250],
							true,
						],
						["Before that, click the pear", [250], true],
						["Click the pear first", [250], true],
						["Also click the pear before that", [250], true],
						["Also click the pear first", [250], true],
						["Zoom in on that", [750], true],
						["Also select the pear", [750, 250], false],
						['Also select the pear labeled "first"', [750, 250], false],
						["Actually, select the orange", [500], false],
						[apple, [750], false],
					] as const) {
						const release = await begin();
						await deliver(words);
						release();
						await says(replaced ? `${scopedResult} ${done}` : done);
						expect(inputs.map(({ x }) => x)).toEqual([...targets]);
						const planned =
							targets.length > 1
								? `${apple}\nWhen that is finished: ${words}`
								: words;
						expect([...new Set(plans.map(({ task }) => task))]).toEqual([
							...new Set([apple, planned]),
						]);
					}
					if (mode.endsWith("Typed")) return;
					const release = await begin();
					await deliver("Select all");
					release();
					await says(`${scopedResult} Requested select all.`);
					expect(inputs.map(({ action, text }) => [action, text])).toEqual([
						["press", "cmd+a"],
					]);
					expect(plans.map(({ task }) => task)).toEqual([apple]);
					return;
				}
				if (mode.startsWith("lessonQueuedAdditiveMarkers")) {
					const deliver = mode.endsWith("Typed") ? typed : speak;
					const result = async () => {
						await click(0);
						if (!acts) {
							for (let index = 1; index <= 3; index++) {
								await until(
									() =>
										!element("review").hidden ||
										element("caption").textContent.endsWith(done),
									"another card or completion",
								);
								if (element("review").hidden) break;
								await click(index);
							}
						}
						await until(
							() => element("caption").textContent.endsWith(done),
							"the planner's completion was shown",
						);
						await Bun.sleep(200);
						expect(inputs.every(({ action }) => action === "click")).toBe(true);
						expect(posted).toEqual([]);
						expect(watchChecks).toBe(0);
						expect(element("review").hidden).toBe(true);
						return inputs.map(({ x }) => x);
					};
					const observed: [string, readonly number[], string[]][] = [];
					const expected: typeof observed = [];
					for (const [words, targets] of [
						["Click the pear as well", [750, 250]],
						["Select the pear as well", [750, 250]],
						["Click the pear also", [750, 250]],
						["Click the pear in addition", [750, 250]],
						["Klick noch die Birne", [750, 250]],
						["Klick zusätzlich die Birne", [750, 250]],
						["Klick die Birne noch dazu", [750, 250]],
						["Please also tap the pear.", [750, 250]],
						["Wähle die Birne zusätzlich, bitte.", [750, 250]],
						["Tap the pear, as well, please.", [750, 250]],
						["Klick außerdem noch die Birne", [750, 250]],
						["Click the pear additionally", [750, 250]],
						["Plus, click the pear", [750, 250]],
						["Click the pear on top of that", [750, 250]],
						["Nimm auch die Birne", [750, 250]],
						["Additionally, select the pear.", [750, 250]],
						["Tap, on top of that, the pear.", [750, 250]],
						["Wähle bitte außerdem die Birne.", [750, 250]],
						["Wähle die Birne obendrein.", [750, 250]],
						["Additionally, please click the pear", [750, 250]],
						["Okay, and also click the pear", [750, 250]],
						["Now also click the pear", [750, 250]],
						["Double-click the pear as well", [750, 250]],
						["Furthermore, click the pear", [750, 250]],
						["Klick die Birne auch noch an", [750, 250]],
						["Kannst du auch die Birne anklicken?", [750, 250]],
						["Tippe außerdem auf die Birne", [750, 250]],
						["Markier noch die Birne", [750, 250]],
						["Could you please double click the pear too?", [750, 250]],
						["Könntest du bitte die Birne zusätzlich markieren?", [750, 250]],
						["Could you also click the pear?", [750, 250]],
						["Would you mind clicking the pear as well?", [750, 250]],
						["Tap on the pear as well, if you can", [750, 250]],
						["Make sure to click the pear as well", [750, 250]],
						["Further, click the pear", [750, 250]],
						["Besides that, click the pear", [750, 250]],
						["Right after, click the pear", [750, 250]],
						["Click the pear in addition to the apple", [750, 250]],
						["Click the pear besides the apple", [750, 250]],
						["Click the pear as well as that", [750, 250]],
						["Select the pear in addition to that", [750, 250]],
						["Select the pear along with it", [750, 250]],
						["Click the pear too and then the fig", [750, 250, 625]],
						["Follow that by clicking the pear", [750, 250]],
						["Oh, and click the pear as well", [750, 250]],
						["As an extra step, tap the pear", [750, 250]],
						["Klick im Anschluss die Birne an", [750, 250]],
						["Ah, also click the pear", [750, 250]],
						["Im Anschluss klick die Birne", [750, 250]],
						["Finally, click the pear", [750, 250]],
						["Zuletzt klick die Birne", [750, 250]],
						["Could you follow it up by selecting the pear?", [750, 250]],
						["For the final step, choose the pear", [750, 250]],
						["Kannst du im Anschluss die Birne anklicken?", [750, 250]],
						["Follow that by tapping the pear instead of the apple", [250]],
						["Oh, click the pear", [250]],
						['Click the pear named "finally and then the fig"', [250]],
						["I also want the pear clicked", [750, 250]],
						["I'd like the pear clicked too", [750, 250]],
						["Bitte auch noch die Birne klicken", [750, 250]],
						["Die Birne bitte auch anklicken", [750, 250]],
						["Klick die Birne dazu an", [750, 250]],
						["Would you additionally tap the pear, if possible?", [750, 250]],
						["Would you mind also tapping the pear?", [750, 250]],
						["Die Birne bitte ebenfalls markieren", [750, 250]],
						['Select the pear in addition to "Apple"', [750, 250]],
						['Click the pear named "too and then the fig"', [250]],
						['Click the pear labeled "as well" too', [750, 250]],
						["Tap the pear beside the apple", [250]],
						["Tap the pear as well as you can", [250]],
						["Click the pear", [250]],
						["Also click the pear instead of the apple", [250]],
						["Okay, and also tap the pear rather than the apple", [250]],
						["Klick auch die Birne statt des Apfels an", [250]],
						["Click the pear labelled additionally", [250]],
						["Click the pear labeled too", [250]],
						['Click the pear named "as well"', [250]],
						['Also click the pear labeled "instead of the apple"', [750, 250]],
						["Click the pear with the label too", [250]],
						["Actually, also select the orange.", [500]],
						["Select the orange instead.", [500]],
						["Plus, select the orange instead.", [500]],
						["Wähle außerdem nicht das blaue Feld, sondern die Orange.", [500]],
					] as const) {
						const release = await begin();
						await deliver(words);
						if (words.startsWith("Follow that by clicking")) {
							await Bun.sleep(3000);
							expect(plans.map(({ task }) => task)).toEqual([apple]);
							expect(inputs).toEqual([]);
							expect(element("review").hidden).toBe(true);
							expect(element("caption").textContent).not.toBe(done);
						}
						release();
						observed.push([
							words,
							await result(),
							[...new Set(plans.map(({ task }) => task))],
						]);
						expected.push([
							words,
							targets,
							[
								apple,
								targets.length > 1
									? `${apple}\nWhen that is finished: ${words}`
									: words,
							],
						]);
					}
					expect(observed).toEqual(expected);

					const replacements = [
						"Also click the pear, but not the apple",
						"Klick auch die Birne, aber nicht den Apfel",
						"Also, forget the apple and click the pear",
						"Additionally click the pear in place of the apple",
						"Klick zusätzlich die Birne anstelle des Apfels",
						"Next, skip the apple; select the pear",
						"Bitte wähle auch die Birne aber nicht den Apfel",
						"Plus, tap the pear—not the apple",
					];
					const effects = [];
					for (const words of replacements) {
						const release = await begin();
						await deliver(words);
						release();
						effects.push([plans[0]?.task, await result(), plans[1]?.task]);
					}

					const release = await begin();
					await speak("No, the mango instead");
					await openBox();
					release();
					const firstPlan = ipc.mock.calls.findLastIndex(
						([channel]) => channel === "mac-assist:planStep",
					);
					await ipc.mock.results[firstPlan]!.value;
					const newWords = "Also click the pear, not the mango";
					await send(newWords);
					effects.push([plans[0]?.task, await result(), plans[1]?.task]);
					expect(effects).toEqual(
						[...replacements, newWords].map((words) => [apple, [250], words]),
					);
					await Bun.sleep(3000);
					expect(inputs.map(({ x }) => x)).toEqual([250]);
					expect(element("caption").textContent).toBe(done);

					for (const control of ["mute", "stop"] as const) {
						const release = await begin();
						await deliver("Klick außerdem noch die Birne.");
						await Bun.sleep(300);
						element(control).click();
						release();
						await Bun.sleep(500);
						expect(plans.map(({ task }) => task)).toEqual([apple]);
						expect(inputs).toEqual([]);
						expect(posted).toEqual([]);
						expect(watchChecks).toBe(0);
						expect(element("review").hidden).toBe(true);
						expect(element("caption").textContent).not.toBe(done);
						if (control === "mute") {
							// A new typed request while muted cannot revive a queued input.
							await typed("Select the orange instead.");
							expect(await result()).toEqual([500]);
							element("mute").click();
						}
					}
					return;
				}
				if (mode.startsWith("lessonQueuedEditing")) {
					const scenario = mode.slice("lessonQueuedEditing".length);
					const finish = "The requested steps are done.";
					const noInput = () => {
						expect(inputs).toHaveLength(0);
						expect(element("review").hidden).toBe(true);
						expect(element("caption").textContent).not.toContain(finish);
					};
					const escape = () => {
						for (const type of ["keydown", "keyup"])
							field.dispatchEvent(
								new browser.KeyboardEvent(type, {
									key: "Escape",
									bubbles: true,
								}),
							);
					};
					if (scenario === "Controls") {
						for (const [deliver, words, enter] of [
							[speak, "Leave the apple alone; pick the fig.", ""],
							[typed, "Gemeint war die Pflaume.", ""],
							[
								speak,
								"Eigentlich meinte ich die Aprikose.",
								"Markiere die Kirsche.",
							],
							[typed, "Use the grape in its place.", "Make it the peach."],
						] as const) {
							const release = await begin();
							await deliver(words);
							await openBox();
							release();
							await Bun.sleep(300);
							noInput();
							if (enter) await send(enter);
							else escape();
							await complete([apple, enter || words], [500], true);
						}
						const release = await begin();
						const end = await beginSpeech();
						release();
						await Bun.sleep(300);
						await end("Eigentlich die Mandarine.");
						await complete([apple, "Eigentlich die Mandarine."], [500], true);
						return;
					}
					const release = await begin();
					const late = scenario.startsWith("Late");
					const twoSteps = scenario === "LateTwoSteps";
					const finishSpeech =
						scenario === "LateOverlap" ? await beginSpeech() : speak;
					let words = "No, the lime instead";
					if (scenario === "W6") words = "Instead, select the orange";
					else if (twoSteps) words = "Nein, lieber die Mango.";
					else if (late) words = "No, the mango instead";
					if (!late) await (scenario === "W6" ? typed : speak)(words);
					await openBox();
					const firstPlan = ipc.mock.calls.findLastIndex(
						([channel]) => channel === "mac-assist:planStep",
					);
					release();
					await ipc.mock.results[firstPlan]!.value;
					// L1 submits on the next tick after the first plan's IPC reply.
					await Bun.sleep(scenario === "L1" ? 0 : 300);
					noInput();
					if (late) {
						// The follow-on to the apple must be dropped with the apple.
						if (twoSteps) await speak("Danach klick auf die Pflaume.");
						await finishSpeech(words);
						noInput();
					}
					if (scenario === "W12" || scenario === "LateStatus") {
						jobHolds = [];
						await send("What is Codex doing?");
						await until(() => jobHolds?.length === 1, "status sent");
						noInput();
						const [reply] = jobHolds!;
						jobHolds = undefined;
						reply!.resolve();
						await until(
							() =>
								plans.length > 1 ||
								element("caption").textContent?.includes(
									"Please ask again.",
								) === true,
							"replacement resumed or reported dropped",
						);
						if (element("caption").textContent?.includes("Please ask again.")) {
							await says(
								`I didn't run your new request or continue the previous task. Please ask again. ${agentAnswer}`,
							);
							await Bun.sleep(300);
							noInput();
							expect(plans.map(({ task }) => task)).toEqual([apple]);
						} else await complete([apple, words], [500]);
						expect(posted).toEqual(["status"]);
					} else if (scenario === "LateEscape") {
						escape();
						await complete([apple, words], [500]);
					} else if (scenario === "LateTypedReplacement") {
						const newer = "Select the fig instead.";
						await send(newer);
						await complete([apple, newer], [500]);
					} else if (twoSteps) {
						const next = "Danach klick auf die Birne.";
						const last = "Und dann klick auf die Traube.";
						await speak(next);
						noInput();
						await send(last);
						await complete(
							[
								apple,
								`${words}\nWhen that is finished: ${next}\nWhen that is finished: ${last}`,
							],
							[500, 250, 625],
						);
						expect(posted).toEqual([]);
					} else {
						const next =
							scenario === "LateSpokenStep"
								? "After that, tap the pear"
								: "and then click the pear";
						if (scenario === "LateSpokenStep") {
							await speak(next);
							noInput();
							escape();
						} else await send(next);
						await complete(
							[apple, `${words}\nWhen that is finished: ${next}`],
							[500, 250],
						);
						expect(posted).toEqual([]);
					}
					return;
				}
				if (mode.startsWith("lessonQueuedReplacement")) {
					const isTyped = mode === "lessonQueuedReplacementTyped";
					const replace = isTyped ? typed : speak;
					const follow = isTyped ? speak : typed;
					const next = "Follow that by clicking the pear";
					const cases = isTyped
						? ([
								["Instead, select the orange", next, follow],
								[
									"Nein, markiere das blaue Feld",
									"Danach klick auf die Birne",
									replace,
								],
							] as const)
						: ([
								["No, the lime instead", next, replace],
								[
									'Click the orange named "and then the plum"',
									next,
									follow,
									true,
								],
								[
									"Wähle das blaue Feld",
									"Und dann klick auf die Birne",
									follow,
									true,
								],
							] as const);
					for (const [words, step, sendNext, replaced] of cases) {
						const release = await begin();
						// A step belonging to the old request must not come along.
						await speak("After that, click the plum");
						await replace(words);
						await sendNext(step);
						release();
						await until(
							() =>
								plans.length > 1 ||
								element("caption").textContent?.includes(
									"Please ask again.",
								) === true,
							"replacement routed or refused",
							6000,
						);
						expect({
							replanned: plans[1]?.task,
							refused:
								element("caption").textContent?.includes("Please ask again."),
						}).toEqual({
							replanned: `${words}\nWhen that is finished: ${step}`,
							refused: false,
						});
						await complete(
							[apple, `${words}\nWhen that is finished: ${step}`],
							[500, 250],
							replaced,
						);
						expect(posted).toEqual([]);
					}
					for (const control of ["mute", "stop"]) {
						const release = await begin();
						await replace("Select the green swatch");
						await follow(next);
						element(control).click();
						release();
						await Bun.sleep(400);
						expect(plans.map(({ task }) => task)).toEqual([apple]);
						expect(inputs).toHaveLength(0);
						expect(element("review").hidden).toBe(true);
						expect(posted).toEqual([]);
						expect(watchChecks).toBe(0);
						if (control === "mute") {
							element("mute").click();
							const fresh = "Open the blue folder";
							await typed(fresh);
							await complete([apple, fresh], [500]);
							expect(posted).toEqual([]);
						}
					}
					return;
				}
				if (mode.startsWith("lessonQueuedAfterMute")) {
					const release = await begin();
					const unmuted = mode.startsWith("lessonQueuedAfterMuteUnmuted")
						? (mode.slice(
								"lessonQueuedAfterMuteUnmuted".length,
							) as keyof typeof afterUnmute)
						: undefined;
					const late = mode.endsWith("LatePlan") || unmuted === "LongHold";
					const pending = mode.endsWith("PendingSpeech");
					const open = pending || mode.endsWith("OpenBox");
					if (pending) await speak("No, the mango instead");
					if (late && !unmuted) await speak("And then click the plum");
					if (open) await openBox();
					const firstPlan = ipc.mock.calls.findLastIndex(
						([channel]) => channel === "mac-assist:planStep",
					);
					if (unmuted === "Spoken") deaf = recognizer;
					element("mute").click();
					const finishPlan = async () => {
						release();
						await ipc.mock.results[firstPlan]!.value;
						await Bun.sleep(250);
					};
					if (unmuted && !open) element("mute").click();
					if (!late) await finishPlan();
					if (unmuted && open) element("mute").click();

					const enter = open ? send : typed;
					const fresh = unmuted ? afterUnmute[unmuted] : "Click the pear.";
					const needsContext = unmuted !== "Spoken" && !mode.endsWith("Plain");
					const unavailable =
						"There’s no active request for that next step. Type what you want to do as a new request.";
					if (needsContext) {
						const words = unmuted
							? fresh
							: late
								? "Und dann klick auf die Birne"
								: "and then click the pear";
						if (unmuted === "LongHold") await Bun.sleep(3000);
						await enter(words);
						await says(unavailable);
						if (late) await finishPlan();
						if (unmuted === "ClosedBox") {
							await typed(words);
							await says(unavailable);
						}
						expect(element("caption").textContent).toBe(unavailable);
						expect(plans.map(({ task }) => task)).toEqual([apple]);
						expect(inputs).toEqual([]);
						expect(element("review").hidden).toBe(true);
						expect(watchChecks).toBe(0);
					}
					const standalone = needsContext ? "Click the pear." : fresh;
					await (unmuted === "Spoken" ? speak : typed)(standalone);
					await complete([apple, standalone], [250]);
					expect(posted).toEqual([]);
					expect(element("mute").getAttribute("aria-pressed")).toBe(
						String(!unmuted),
					);
					element("stop").click();
					return;
				}
				const notSent = "were not sent";
				if (mode === "lessonQueuedMutedJobs") {
					for (const send of [speak, typed])
						for (const words of [
							"Stop Codex",
							"What is Codex doing?",
							"Ask Codex to sort the invoices",
						]) {
							const release = await begin();
							await send(words);
							element("mute").click();
							expect(element("caption").textContent).toContain(notSent);
							release();
							await Bun.sleep(300);
							element("mute").click();
							// Muting reset the recognizer.
							deaf = recognizer;
							await speak("Click the pear");
							await Bun.sleep(700);
							await click(0);
							await says("The requested steps are done.");
							expect(posted).toEqual([]);
						}
					// Words for the screen were no job command.
					const release = await begin();
					await speak("Click the orange");
					element("mute").click();
					expect(element("caption").textContent).not.toContain(notSent);
					release();
					element("stop").click();
					return;
				}
				if (mode.startsWith("lessonQueuedEnded")) {
					const release = await begin();
					await (mode === "lessonQueuedEndedSpokenJob" ? speak : typed)(
						"Stop Codex",
					);
					microphone.dispatchEvent(new Event("ended"));
					await until(() => calls("end") === 1, "session ended");
					release();
					await Bun.sleep(400);
					expect(posted).toEqual([]);
					expect(element("status").textContent).toContain(notSent);
					return;
				}
				if (
					mode === "lessonQueuedUnpunctuated" ||
					mode === "lessonQueuedAdditive"
				) {
					const cases =
						mode === "lessonQueuedUnpunctuated"
							? [
									"When you're done click the pear",
									"Once that's done click the pear",
									"Wenn du fertig bist klick die Birne",
									"When that is finished click the pear.",
									"Once youve finished it select the pear",
									"Sobald du damit durch bist wähle die Birne",
								]
							: [
									"After you're done, click the pear",
									"After you finish click the pear",
									"Click the pear too",
									"Wähle auch die Birne",
								];
					for (const how of [speak, typed]) {
						for (const words of cases) {
							const release = await begin();
							await how(words);
							release();
							await complete(
								[apple, `${apple}\nWhen that is finished: ${words}`],
								[750, 250],
							);
						}
					}
					if (mode === "lessonQueuedAdditive") {
						const replacement = "Actually select the orange too";
						const release = await begin();
						await speak("After you finish click the pear");
						await typed(replacement);
						release();
						await complete([apple, replacement], [750]);
					}
					element("stop").click();
					return;
				}
				if (mode === "lessonQueuedClarification") {
					const clarification = () =>
						element("caption").textContent?.includes("I’m not watching yet") ===
						true;
					for (const [how, words] of [
						[speak, "When is that done, click the pear"],
						[typed, "Wenn der Fortschrittsbalken fertig ist klick die Birne"],
					] as const) {
						appeared = false;
						const release = await begin();
						await how(words);
						await until(clarification, "clarification shown", 6000);
						release();
						const done = calls("done");
						await click(0);
						await until(() => calls("done") > done, "earlier task finished");
						await Bun.sleep(300);
						expect(clarification()).toBe(true);
						expect(element("caption").textContent).not.toContain(
							"The requested steps are done.",
						);
						expect(inputs.map(({ x }) => x)).toEqual([750]);
						expect(watchChecks).toBe(0);
						await speak("[cough]");
						expect(clarification()).toBe(true);
						await how("When the progress bar is finished, click the pear");
						await until(
							() => watchChecks > 0 && !element("watch").hidden,
							"restated condition checked",
						);
						expect(clarification()).toBe(false);
						expect(inputs.map(({ x }) => x)).toEqual([750]);
						await Bun.sleep(600);
						expect(inputs.map(({ x }) => x)).toEqual([750]);
						appeared = true;
						await until(
							() => plans.some(({ task }) => task === "click the pear"),
							"screen follow-up planned after change",
							6000,
						);
						await click(1);
						await says("The requested steps are done.");
						expect(inputs.map(({ x }) => x)).toEqual([750, 250]);
					}
					const release = await begin();
					await speak("Sobald du damit durch bist wähle die Birne");
					await typed("Stop");
					release();
					await Bun.sleep(600);
					expect(inputs).toHaveLength(0);
					expect(plans.map(({ task }) => task)).toEqual([apple]);
					expect(element("review").hidden).toBe(true);
					return;
				}
				const conditional = mode === "lessonQueuedConditional";
				if (
					mode === "lessonQueuedNegatedJobs" ||
					mode === "lessonQueuedJobSelection"
				) {
					const server = jobServer!;
					agentJobs = undefined;
					const start = (job: string) =>
						server.handoff!.start({ do: "start", who: "Codex", job });
					const effects = () =>
						server.calls.filter((path) => path !== "workItems/listAttempts");
					const first = "sort the invoices";
					await start(first);
					const record: unknown[] = [];
					const wanted: unknown[] = [];
					/** Lets a screen request, and any card for it, play out. */
					const settle = async (ms = 1200) => {
						const until = performance.now() + ms;
						while (performance.now() < until) {
							await Bun.sleep(100);
							if (!acts && !element("review").hidden) element("allow").click();
						}
					};
					const check = async (
						said: string,
						how: string,
						deliver: typeof typed,
						ms?: number,
					) => {
						const before = effects().length;
						plans.length = inputs.length = 0;
						await deliver(said);
						await settle(ms);
						record.push([
							how,
							"idle",
							said,
							plans.length,
							inputs.length,
							effects().length - before,
						]);
						wanted.push([how, "idle", said, 0, 0, 0]);

						const release = await begin();
						const original = plans[0]?.signal;
						await deliver(said);
						const held = plans.length === 1 && original?.aborted === false;
						release();
						await settle(ms);
						record.push([
							how,
							"held",
							said,
							held,
							plans.map(({ task }) => task),
							inputs.map(({ x }) => x),
							effects().length - before,
						]);
						// Only the original request is planned: hold, resume, then verify the click.
						wanted.push([
							how,
							"held",
							said,
							true,
							[apple, apple, apple, apple, apple],
							[750],
							0,
						]);
					};
					if (mode === "lessonQueuedJobSelection") {
						const second = "organize the receipts";
						await start(second);
						for (const [how, deliver] of [
							["typed", typed],
							["speech", speak],
						] as const) {
							for (const said of [
								"Cancel neither the older nor the newer Codex job",
								"Keep both Codex jobs running in the background",
								"Leave the later job for Codex going until I get back",
								"Brich weder den älteren noch den jüngeren Codex-Auftrag ab",
								"Lass den neueren Codex-Auftrag im Hintergrund weiterlaufen",
								"Cancel either the earlier or the later Codex task",
								"Pausiere den jüngeren Codex-Auftrag bis morgen",
							])
								await check(said, how, deliver, 4000);
							for (const said of [
								'Type "Keep the newer Codex job running in the background"',
								"Schreib „Brich weder den älteren noch den jüngeren Codex-Auftrag ab“",
								"Click the newer Codex job tab",
								"Close the older Codex job window",
							]) {
								const before = effects().length;
								plans.length = inputs.length = 0;
								await deliver(said);
								await settle();
								expect([...new Set(plans.map(({ task }) => task))]).toEqual([
									said,
								]);
								expect(inputs).toHaveLength(1);
								expect(effects()).toHaveLength(before);
							}
						}
						expect(record).toEqual(wanted);
						expect(server.created).toEqual([first, second]);
						expect(server.asked).toEqual([]);
						plans.length = inputs.length = 0;
						const before = effects().length;
						await typed("Stop Codex");
						await settle(4000);
						await speak("Stop Codex");
						await settle(4000);
						expect(server.asked).toEqual([second, first]);
						expect(server.stopped).toEqual([second, first]);
						expect(effects().slice(before)).toEqual([
							"workItems/stopAttempt",
							"workItems/stopAttempt",
						]);
						expect(plans).toEqual([]);
						expect(inputs).toEqual([]);
						element("stop").click();
						return;
					}
					for (const [index, said] of [
						"Don't cancel the Codex job",
						"Never terminate Codex's job",
						"Please do not wipe out the job you gave Codex",
						"You shouldn't shut that Codex run down",
						"Brich den Codex Auftrag nicht ab",
						"Du sollst den Auftrag von Codex niemals beenden.",
						"Würg den Codex-Auftrag bloß nicht ab",
						"Kannst du den Codex-Auftrag bitte nicht abbrechen?",
					].entries()) {
						const deliver = index % 2 ? speak : typed;
						await check(said, deliver === typed ? "typed" : "speech", deliver);
					}
					// The command itself asks, and screen words stay screen requests.
					for (const [said, planned] of [
						["Cancel the Codex job", 0],
						["Brich den Codex Auftrag ab", 0],
						["Cancel the Codex job, not the other one", 0],
						["Don't click either of the Codex jobs", 1],
						['Type "don\'t cancel either of the Codex jobs"', 1],
					] as const) {
						plans.length = inputs.length = 0;
						await typed(said);
						await settle();
						record.push([
							said,
							[...new Set(plans.map(({ task }) => task))],
							inputs.length,
						]);
						wanted.push([said, planned ? [said] : [], planned]);
					}
					const stop = async (titles: string[]) => {
						const before = effects().length;
						const stopped = server.stopped.length;
						const planCount = plans.length;
						const inputCount = inputs.length;
						await typed("Stop Codex");
						await settle();
						expect(server.asked.toSorted()).toEqual(titles.toSorted());
						expect(server.stopped.toSorted()).toEqual(titles.toSorted());
						expect(effects().slice(before)).toEqual(
							titles.slice(stopped).map(() => "workItems/stopAttempt"),
						);
						expect(plans).toHaveLength(planCount);
						expect(inputs).toHaveLength(inputCount);
					};
					for (const [how, deliver] of [
						["typed", typed],
						["speech", speak],
					] as const)
						for (const said of [
							"Don't cancel either of the Codex jobs",
							"Bitte brich keine Codex-Aufträge ab",
							"Bitte brich keinen der Codex-Aufträge ab",
						])
							await check(said, how, deliver, 4000);
					expect(server.asked).toEqual([]);
					await stop([first]);

					const more = ["organize the receipts", "draft the summary"];
					for (const title of more) await start(title);
					for (const [how, deliver] of [
						["typed", typed],
						["speech", speak],
					] as const)
						for (const said of [
							"Cancel none of the Codex tasks",
							"Bitte stoppe keinen meiner Codex-Aufträge",
							"Beende bitte weder den ersten noch den zweiten Codex-Auftrag",
							"Leave both Codex jobs running",
							"Stop neither the first nor the second Codex task",
							"Stopp bitte keine unserer Codex-Aufgaben",
							"Lass meine beiden Codex-Aufträge weiterlaufen",
							"Keep each of my Codex tasks going",
						])
							await check(said, how, deliver, 4000);
					expect(server.asked).toEqual([first]);
					await stop([first, ...more]);
					expect(record).toEqual(wanted);
					expect(server.created).toEqual([first, ...more]);
					element("stop").click();
					return;
				}
				if (mode === "lessonQueuedJobEffects") {
					const server = jobServer!;
					agentJobs = undefined;
					const next = "And then click the pear";
					const tasks = [apple, `${apple}\nWhen that is finished: ${next}`];
					const stopped: string[] = [];
					for (const [title, stop, goOn] of [
						[
							"sort the invoices",
							"Stopp: was Codex gerade macht",
							"Nein, stopp nicht, was Codex gerade macht.",
						],
						[
							"file the receipts",
							"Brich bitte ab, was Codex gerade tut.",
							"Auf keinen Fall abbrechen – was Codex gerade tut!",
						],
						[
							"label the photos",
							"Was Codex, gerade macht; bitte stoppen",
							"Stopp bloß nicht, was Codex gerade macht",
						],
					] as const) {
						const prior = [...stopped];
						let release = await begin();
						await typed(`Ask Codex to ${title}`);
						await speak(next);
						expect(server.created).toEqual(prior);
						release();
						await complete(tasks, [750, 250]);
						expect(server.created).toEqual([...prior, title]);

						release = await begin();
						await typed(next);
						await typed(goOn);
						await speak(stop);
						expect(server.asked).toEqual(prior);
						release();
						await complete(tasks, [750, 250]);
						stopped.push(title);
						expect(server.asked).toEqual(stopped);
						expect(server.stopped).toEqual(stopped);

						release = await begin();
						await typed(next);
						await speak(stop);
						release();
						await complete(tasks, [750, 250]);
						expect(server.asked).toEqual(stopped);
						expect(server.stopped).toEqual(stopped);
					}
					// A full stop and an unknown verb leave open what is meant: a
					// question, no stop and no screen request, and the task goes on.
					await server.handoff!.start({
						do: "start",
						who: "Codex",
						job: "scan the receipts",
					});
					const release = await begin();
					await typed(next);
					await speak("Halt. Was Codex da so treibt");
					release();
					await until(
						() =>
							element("caption").textContent?.startsWith(
								"Do you mean the job Codex has?",
							) === true,
						"job question",
						6000,
					);
					await complete(tasks, [750, 250]);
					expect(server.asked).toEqual(stopped);
					element("stop").click();
					return;
				}
				if (
					mode === "lessonQueuedSpokenJobs" ||
					mode === "lessonQueuedTypedJobs"
				) {
					const send = mode === "lessonQueuedSpokenJobs" ? speak : typed;
					const status = "What is Codex doing?";
					const stop = "Stop Codex";
					const start = "Ask Codex to delete the apple file";
					const next = "And then click the pear";
					const outcomes: string[][] = [];
					for (const words of [
						[stop, next],
						[status, next],
						[start, next],
						[status, stop],
						[stop, status],
						[next, stop],
						[start, "And then select the pear", status, stop],
					]) {
						const release = await begin();
						for (const word of words) await send(word);
						expect(posted).toEqual([]);
						release();
						const after = words.find((word) => word.startsWith("And then"));
						await complete(
							after
								? [apple, `${apple}\nWhen that is finished: ${after}`]
								: [apple, apple],
							after ? [750, 250] : [750],
						);
						outcomes.push([...posted]);
					}
					expect(outcomes).toEqual([
						["stop"],
						["status"],
						["start"],
						["status", "stop"],
						["stop", "status"],
						["stop"],
						["start", "status", "stop"],
					]);

					// The newer answer cannot resume the screen task before the
					// earlier stop answers, and a refusal remains visible afterward.
					let release = await begin();
					const warning = "Codex may not have been stopped: Fixture refused.";
					agentStop = Promise.resolve(refusedStop(warning));
					jobHolds = [];
					await send(stop);
					await send(next);
					await send(status);
					release();
					await until(() => jobHolds?.length === 2, "both job commands sent");
					const [stopReply, statusReply] = jobHolds;
					jobHolds = undefined;
					statusReply!.resolve();
					await Bun.sleep(400);
					expect(inputs).toHaveLength(0);
					expect(plans.map(({ task }) => task)).toEqual([apple]);
					expect(element("review").hidden).toBe(true);
					stopReply!.resolve();
					await complete(
						[apple, `${apple}\nWhen that is finished: ${next}`],
						[750, 250],
					);
					expect(posted).toEqual(["stop", "status"]);
					expect(element("stop-note").textContent).toContain(warning);
					element("stop-note").querySelector("button")!.click();
					agentStop = undefined;

					// A replacement acts alone, and its answer is not overwritten
					// by the late status. Mentioning Codex in a screen task posts nothing.
					const replacement = "Open the Codex settings";
					release = await begin();
					jobHolds = [];
					await send(status);
					await send(next);
					await send(replacement);
					release();
					await until(() => jobHolds?.length === 1, "earlier status sent");
					await complete([apple, replacement], [750], true);
					jobHolds[0]!.resolve();
					jobHolds = undefined;
					await Bun.sleep(400);
					expect(posted).toEqual(["status"]);
					expect(inputs.map(({ x }) => x)).toEqual([750]);
					expect(element("caption").textContent).toBe(
						`${scopedResult} ${done}`,
					);

					// Session Stop cancels undispatched jobs, even a start and
					// a job stop waiting together, and says they were not sent.
					release = await begin();
					await send(start);
					await send(stop);
					await send("Stop");
					await until(() => calls("end") === 1, "session stopped");
					release();
					await Bun.sleep(400);
					element("allow").click();
					expect(posted).toEqual([]);
					expect(inputs).toHaveLength(0);
					expect(plans.map(({ task }) => task)).toEqual([apple]);
					expect(element("status").textContent).toContain("were not sent");
					return;
				}
				const first = conditional
					? "As soon as you've completed it, click the pear"
					: "And then click the pear";
				const second = conditional
					? "Sobald du damit durch bist, klick die Pflaume"
					: "Anschließend klick die Pflaume";
				for (const how of [typed, speak]) {
					const exact = conditional
						? "When you're done, click the pear"
						: "After that, click the pear";
					const release = await begin();
					await how(exact);
					release();
					await complete(
						[apple, `${apple}\nWhen that is finished: ${exact}`],
						[750, 250],
					);
					expect(posted).toEqual([]);
				}
				for (const [one, two] of [
					[typed, speak],
					[speak, typed],
				] as const) {
					const release = await begin();
					await one(first);
					await speak("What is Codex doing?");
					await two(second);
					await speak("What is Codex doing?");
					release();
					await complete(
						[
							apple,
							`${apple}\nWhen that is finished: ${first}\nWhen that is finished: ${second}`,
						],
						[750, 250, 500],
					);
					expect(posted).toEqual(["status", "status"]);
				}
				if (conditional) {
					for (const how of [typed, speak]) {
						const release = await begin();
						appeared = false;
						await how("When the progress bar has finished, click the pear");
						release();
						await until(() => !element("watch").hidden, "screen watch armed");
						await click(0);
						await says("The requested steps are done.");
						expect(inputs.map(({ x }) => x)).toEqual([750]);
						appeared = true;
						await click(1);
						await says("The requested steps are done.");
						await Bun.sleep(200);
						expect(inputs.map(({ x }) => x)).toEqual([750, 250]);
						expect(plans.at(-1)?.task).toBe("click the pear");
					}
				} else {
					const replacement = "Instead, select the orange";
					let release = await begin();
					await typed(first);
					await typed(replacement);
					release();
					await complete([apple, replacement], [750]);
					release = await begin();
					await typed(first);
					await typed("Stop");
					release();
					await Bun.sleep(600);
					element("allow").click();
					expect(inputs).toHaveLength(0);
					expect(plans.map(({ task }) => task)).toEqual([apple]);
				}
				element("stop").click();
				return;
			}
			/** Status, stop and a new job, each posted once and never planned. */
			const jobs = async (
				posted: string[],
				[status, stop, start]: readonly [string, string, string],
			) => {
				const before = plans.length;
				const from = posted.length;
				for (const [words, done] of [
					[status, "status"],
					[stop, "stop"],
					[start, "start"],
				] as const) {
					const count = posted.length;
					await typed(words);
					await until(() => posted.length > count, `${done} posted`, 6000);
				}
				await Bun.sleep(300);
				expect(posted.slice(from)).toEqual(["status", "stop", "start"]);
				for (const { task } of plans.slice(before))
					expect([status, stop, start]).not.toContain(task);
			};
			if (mode === "lessonPairs") {
				const posted = (agentJobs = []) as string[];
				const status = "What is Codex doing?";
				const stop = "Stop Codex";
				const reset = () => {
					inputs.length = plans.length = posted.length = 0;
					jobHolds = [];
				};
				const finished = async (task: string) => {
					await ran(task);
					expect(plans.every((plan) => plan.task === task)).toBe(true);
					if (!acts) {
						expect(inputs).toHaveLength(0);
						element("allow").click();
					}
					await says("The requested steps are done.");
					expect(inputs.map(({ x }) => x)).toEqual([750]);
				};
				/** Both commands out while the task is still at its first plan. */
				const pair = async (
					first: (words: string) => Promise<unknown>,
					second: (words: string) => Promise<unknown>,
				) => {
					reset();
					const held = (holdLesson = Promise.withResolvers<void>());
					await speak(apple);
					await until(() => plans.length === 1, "plan held");
					await first(status);
					// The first reply says what the task is.
					holdLesson = undefined;
					held.resolve();
					await until(() => jobHolds?.length === 1, "status out", 6000);
					await second(stop);
					await until(() => jobHolds?.length === 2, "stop out", 6000);
				};
				const answer = async (reversed: boolean) => {
					const order = [...(jobHolds ?? [])];
					jobHolds = undefined;
					if (reversed) order.reverse();
					for (const job of order) {
						job.resolve();
						await Bun.sleep(150);
					}
				};
				for (const control of [speak, typed]) {
					await pair(typed, speak);
					await control("stop watching");
					const [older, newer] = jobHolds!;
					jobHolds = undefined;
					// The local command must keep waiting even after the newer job replies.
					for (const reply of [newer!, older!]) {
						await Bun.sleep(450);
						expect(plans.map(({ task }) => task)).toEqual([apple]);
						expect(element("review").hidden).toBe(true);
						expect(inputs).toHaveLength(0);
						reply.resolve();
					}
					await finished(apple);
					expect(posted).toEqual(["status", "stop"]);
				}
				for (const [first, second] of [
					[speak, speak],
					[typed, typed],
					[speak, typed],
					[typed, speak],
				])
					for (const reversed of [false, true]) {
						await pair(first!, second!);
						await answer(reversed);
						await finished(apple);
						expect(posted).toEqual(["status", "stop"]);
					}
				// A refused stop is still told, and the task still goes on.
				for (const reversed of [false, true]) {
					agentStop = Promise.resolve(
						refusedStop("Codex may not have been stopped: x"),
					);
					await pair(speak, speak);
					await answer(reversed);
					await finished(apple);
					agentStop = undefined;
				}
				// Calling it off while both are out drops the task for good.
				for (const reversed of [false, true]) {
					await pair(speak, speak);
					await speak("Nevermind.");
					await until(
						() => element("label").textContent === "Cancelled · Listening",
						"cancelled",
					);
					const planned = plans.length;
					await answer(reversed);
					await speak("stop watching");
					await Bun.sleep(600);
					expect(plans).toHaveLength(planned);
					expect(inputs).toHaveLength(0);
					expect(element("review").hidden).toBe(true);
				}
				// So do muting, and other words, which run instead.
				await pair(speak, speak);
				element("mute").click();
				let planned = plans.length;
				await answer(false);
				await Bun.sleep(600);
				expect(plans).toHaveLength(planned);
				expect(inputs).toHaveLength(0);
				element("mute").click();
				const muted = recognizer;
				audio();
				await until(() => recognizer !== muted, "speech starts again");
				utterance = 0;
				for (const [replace, reversed] of [
					[typed, false],
					[speak, true],
				] as const) {
					await pair(speak, speak);
					planned = plans.length;
					const other = "Open the Codex settings";
					await replace(other);
					await ran(other);
					if (!acts) element("allow").click();
					const result =
						"I replaced the previous request. I couldn't apply an order to both requests. Result for the new request only: The requested steps are done.";
					await says(result);
					expect([
						...new Set(plans.slice(planned).map(({ task }) => task)),
					]).toEqual([other]);
					const finished = plans.length;
					await answer(reversed);
					expect(plans).toHaveLength(finished);
					expect(element("caption").textContent).toBe(result);
					expect(inputs.map(({ x }) => x)).toEqual([500]);
				}
				element("stop").click();
				return;
			}
			if (mode === "lessonFollowOn" || mode === "lessonReplacement") {
				const posted = (agentJobs = []) as string[];
				const next = "After that, click the pear";
				const more = "After that, choose the plum";
				const queued = `${apple}\nWhen that is finished: ${next}`;
				/** A first plan that is held, with a step to do after it. */
				const behind = async (...steps: ((words: string) => unknown)[]) => {
					inputs.length = plans.length = posted.length = 0;
					const held = (holdLesson = Promise.withResolvers<void>());
					await speak(apple);
					await until(() => plans.length === 1, "plan held");
					for (const [i, step] of steps.entries()) await step(i ? more : next);
					return () => {
						holdLesson = undefined;
						held.resolve();
					};
				};
				/** The queued step is the one request planned from then on. */
				const carried = async (task: string, targets: number[]) => {
					if (!acts) {
						for (const [index, target] of targets.entries()) {
							await until(
								() => !element("review").hidden,
								`review target ${target}`,
							);
							expect(inputs.map(({ x }) => x)).toEqual(targets.slice(0, index));
							expect(element("review").textContent).toContain(
								`click at ${target / 10}% across`,
							);
							element("allow").click();
							await until(
								() => inputs.length === index + 1,
								`sent target ${target}`,
							);
						}
					}
					await says("The requested steps are done.");
					expect(inputs.map(({ x }) => x)).toEqual(targets);
					expect(plans[0]?.task).toBe(apple);
					expect([...new Set(plans.slice(1).map(({ task }) => task))]).toEqual([
						task,
					]);
				};
				if (mode === "lessonReplacement") {
					const clarified = () =>
						element("caption").textContent?.includes("Please ask again.") ===
						true;
					const noLateAction = async () => {
						element("allow").click();
						await Bun.sleep(400);
						expect(plans.map(({ task }) => task)).toEqual([apple]);
						expect(inputs).toHaveLength(0);
						expect(element("review").hidden).toBe(true);
					};
					for (const [replace, words, command, queue] of [
						[speak, "Open the Codex settings", typed, true],
						[typed, "Select the orange swatch", speak, false],
						[speak, "Actually, highlight the invoice total", speak, true],
					] as const) {
						const release = await behind(...(queue ? [speak] : []));
						await replace(words);
						await command("stop watching");
						release();
						await until(
							() => clarified() || plans.length > 1,
							"clarification or resumed plan",
							6000,
						);
						await noLateAction();
						expect(clarified()).toBe(true);
					}
					for (const reversed of [false, true]) {
						const release = await behind(speak);
						jobHolds = [];
						await speak("Move the date column");
						if (reversed) {
							inputMonitor.write("input\n");
							await until(
								() =>
									element("label").textContent?.startsWith("Paused") === true,
								"manual takeover while the replacement waits",
							);
						}
						await typed("What is Codex doing?");
						release();
						await until(() => jobHolds?.length === 1, "status out", 6000);
						expect(clarified()).toBe(true);
						await speak("Stop Codex");
						await until(() => jobHolds?.length === 2, "stop out", 6000);
						const order = [...jobHolds!];
						jobHolds = undefined;
						if (reversed) order.reverse();
						for (const job of order) {
							job.resolve();
							await Bun.sleep(150);
						}
						element("continue").click();
						await noLateAction();
						expect(posted).toEqual(["status", "stop"]);
					}
					const release = await behind(speak);
					await typed("Open the blue cabinet");
					await speak("stop watching");
					element("stop").click();
					release();
					await noLateAction();
					return;
				}
				const controls = [
					"stop watching",
					"Tedi, stop watching",
					"What is Codex doing?",
					"Stop Codex",
					"Ask Codex to delete the apple file",
					"[cough]",
				];
				for (const control of controls)
					// Typed brackets are words, so a noise is only ever heard.
					for (const how of control === "[cough]" ? [speak] : [speak, typed]) {
						const release = await behind(speak);
						await how(control);
						await Bun.sleep(100);
						release();
						try {
							await carried(queued, [750, 250]);
						} catch (error) {
							throw new Error(`${how.name}: ${control}`, { cause: error });
						}
					}
				// Typed after a spoken control, and two controls, answered either way round.
				for (const reversed of [false, true]) {
					jobHolds = [];
					const release = await behind(speak);
					await speak("What is Codex doing?");
					// The first reply says what the task is, and the command goes out.
					release();
					await until(() => jobHolds?.length === 1, "status out", 6000);
					await typed("Stop Codex");
					await until(() => jobHolds?.length === 2, "stop out", 6000);
					const order = [...jobHolds!];
					jobHolds = undefined;
					if (reversed) order.reverse();
					for (const job of order) {
						job.resolve();
						await Bun.sleep(150);
					}
					await carried(queued, [750, 250]);
					expect(posted).toEqual(["status", "stop"]);
				}
				// A second step keeps the first one, in the order they were said.
				for (const between of [[], ["What is Codex doing?"]]) {
					const release = await behind(speak);
					for (const words of between) await speak(words);
					await speak(more);
					await speak("stop watching");
					release();
					await carried(
						`${queued}\nWhen that is finished: ${more}`,
						[750, 250, 500],
					);
				}
				// A call-off or an ambiguous retraction drops both requests.
				for (const off of ["never mind", "wait", "Codex, never mind"])
					for (const how of [speak, typed]) {
						const release = await behind(speak);
						await speak("What is Codex doing?");
						await how(off);
						if (off === "Codex, never mind")
							await says(
								"I didn't start that. Say it again if you still want it.",
							);
						else
							await until(
								() => element("label").textContent === "Cancelled · Listening",
								"called off",
							);
						release();
						await speak("stop watching");
						await Bun.sleep(500);
						expect(inputs).toHaveLength(0);
						expect(plans).toHaveLength(1);
						expect(element("review").hidden).toBe(true);
					}
				// Words that replace it run alone, also said after a control.
				for (const how of [speak, typed]) {
					const other = "Actually, select the orange";
					const release = await behind(speak);
					await speak("stop watching");
					await how(other);
					release();
					await carried(other, [500]);
				}
				// Stop ends the session with a step queued.
				const release = await behind(speak);
				await speak("stop watching");
				element("stop").click();
				release();
				await until(() => calls("end") === 1, "sharing stopped");
				await Bun.sleep(600);
				expect(plans).toHaveLength(1);
				expect(inputs).toHaveLength(0);
				expect(element("review").hidden).toBe(true);
				return;
			}
			// An ordinary correction is still carried out, with what it corrects.
			if (
				mode === "lessonCorrectedFailure" ||
				mode === "lessonCorrectedCapture"
			) {
				if (mode === "lessonCorrectedFailure") await failedFirst(pear);
				else {
					slowCapture = 1500;
					await speak(pear);
					await Bun.sleep(100);
				}
				await speak("no, click the apple");
				await ran("no, click the apple", pear);
				element("stop").click();
				return;
			}
			const cancelled = () =>
				until(
					() => element("label").textContent === "Cancelled · Listening",
					"called off",
				);
			/** The session is over, and what was out changes nothing. */
			const ended = async () => {
				const planned = plans.length;
				await until(() => calls("end") === 1, "session ended");
				await Bun.sleep(600);
				expect(element("label").textContent).toBe("Sharing stopped");
				expect(element("lesson").hidden).toBe(true);
				expect(element("watch").hidden).toBe(true);
				expect(plans).toHaveLength(planned);
				expect(inputs).toHaveLength(0);
			};
			if (mode === "lessonOffTask") {
				/** A request whose first reply is held back. */
				const pending = async () => {
					const held = (holdLesson = Promise.withResolvers<void>());
					const before = plans.length;
					await speak(apple);
					await until(() => plans.length === before + 1, "plan held");
					return () => {
						holdLesson = undefined;
						held.resolve();
					};
				};
				for (const words of [["Never-mind."], [pear, "Wait."]]) {
					const release = await pending();
					// The second time, another request replaces it first.
					for (const said of words) await typed(said);
					await cancelled();
					const planned = plans.length;
					release();
					await quiet(600);
					expect(plans).toHaveLength(planned);
					for (const { task } of plans)
						expect(task).not.toContain(words.at(-1)!);
				}
				if (!acts) {
					await speak(apple);
					await until(() => !element("review").hidden, "card");
					const approved = calls("approve");
					await typed("Nevermind — thanks.");
					await cancelled();
					// An Allow that comes too late.
					element("allow").click();
					await quiet(600);
					expect(calls("approve")).toBe(approved);
				}
				// The next request stands alone.
				plans.length = 0;
				await speak(apple);
				await ran(apple);
				await until(
					() => (acts ? calls("done") > 0 : !element("review").hidden),
					"next request settled",
				);
				if (!acts) element("allow").click();
				await until(
					() => element("caption").textContent === "The apple is selected.",
					"next request done",
				);
				inputs.length = 0;
				const release = await pending();
				await typed("(Could you stop?)");
				release();
				await ended();
				return;
			}
			if (mode === "lessonOffWatch") {
				const posted = (agentJobs = []) as string[];
				await armWatch();
				// Words to write, a job and the watch keep their own meaning.
				for (const said of ["Stop Codex", "stop watching"]) await typed(said);
				await until(() => element("watch").hidden, "watch stopped");
				expect(posted).toEqual(["stop"]);
				expect(calls("end")).toBe(0);
				expect(plans).toHaveLength(0);
				for (const said of ["Type stop", '"Stop"']) {
					await typed(said);
					await ran(said);
					if (!acts) element("allow").click();
					await until(
						() => element("caption").textContent === "The apple is selected.",
						`written: ${said}`,
					);
					inputs.length = plans.length = 0;
				}
				await armWatch();
				await typed("Enough…");
				await cancelled();
				expect(element("watch").hidden).toBe(true);
				appeared = true;
				await Bun.sleep(1100);
				expect(plans).toHaveLength(0);
				expect(inputs).toHaveLength(0);
				await armWatch();
				await typed("Stopp!");
				appeared = true;
				await ended();
				return;
			}
			if (mode === "lessonOffLesson") {
				for (const failed of [false, true]) {
					if (failed) await failedFirst(lesson);
					else {
						await speak(lesson);
						await shown();
					}
					await typed("Vergiss es");
					await cancelled();
					expect(element("lesson").hidden).toBe(true);
					await Bun.sleep(600);
					expect(inputs).toHaveLength(0);
					// Nothing of the lesson comes along.
					plans.length = 0;
					await speak(apple);
					await ran(apple);
					if (!acts) element("allow").click();
					await until(
						() => element("caption").textContent === "The apple is selected.",
						"next request done",
					);
					inputs.length = 0;
				}
				await speak(lesson);
				await shown();
				await typed("Tedix, stop.");
				await ended();
				return;
			}
			if (mode === "lessonTyped") {
				await armWatch();
				await failedFirst(lesson);
				await seePear();
				await quiet(600);
				await typed(apple);
				// Typed words replace the request: nothing of it comes along.
				await ran(apple);
				await Bun.sleep(600);
				expect(plans.some(({ task }) => task === "click the pear")).toBe(false);
				element("stop").click();
				return;
			}
			if (mode === "lessonTypedControls") {
				const posted = (agentJobs = []) as string[];
				// Wording the other cases don't use, in both languages.
				for (const [off, status, stop, start] of [
					[
						"stop watching",
						"What is Codex doing?",
						"Stop Codex",
						"Ask Codex to tidy the folder",
					],
					[
						"Please quit looking for that.",
						"How is Codex getting on?",
						"No, cancel Codex!",
						"Tell Codex to sort the photos",
					],
					[
						"hör auf zu warten",
						"Was macht Codex gerade?",
						"Beende Codex.",
						"Lass Codex den Ordner aufräumen",
					],
				] as const) {
					await armWatch();
					const before = plans.length;
					await jobs(posted, [status, stop, start]);
					// A job command leaves the watch on.
					expect(element("watch").hidden).toBe(false);
					await typed(off);
					await says("Stopped watching.");
					expect(element("watch").hidden).toBe(true);
					appeared = true;
					await quiet(1100);
					expect(plans).toHaveLength(before);
				}
				// A typed watch is set, not planned, and then acts as a spoken one.
				appeared = false;
				await typed(watchWords);
				await until(() => !element("watch").hidden, "typed watch set");
				await quiet();
				expect(plans).toHaveLength(0);
				// It fires while the next correction is typed: stopping it still counts.
				await openBox();
				await seePear();
				await quiet(300);
				await send("stop watching");
				await quiet(900);
				expect(plans).toHaveLength(0);
				// An ordinary replacement calls off a watch seen behind the open box.
				appeared = false;
				await typed(watchWords);
				await until(() => !element("watch").hidden, "typed watch set");
				await openBox();
				await seePear();
				await send(apple);
				await ran(apple);
				await Bun.sleep(600);
				expect(plans.every(({ task }) => task === apple)).toBe(true);
				expect(inputs).toHaveLength(acts ? 1 : 0);
				element("stop").click();
				return;
			}
			if (mode === "lessonTypedLesson") {
				const posted = (agentJobs = []) as string[];
				const none = (words: string[]) => {
					for (const { task } of plans)
						for (const said of words) expect(task).not.toContain(said);
				};
				const controls = [
					"What is Codex doing?",
					"Stop Codex",
					"stop watching",
				];
				// A lesson on the screen stays through them.
				await speak(lesson);
				await shown();
				for (const said of controls) {
					await typed(said);
					await shown();
					await quiet(300);
				}
				expect(posted).toEqual(["status", "stop"]);
				await speak("siguiente");
				await quiet();
				heard("siguiente", lesson);
				none(controls);
				await neverMind();
				// One whose first plan failed stays too.
				posted.length = plans.length = 0;
				await failedFirst(lesson);
				for (const said of controls) await typed(said);
				await until(() => posted.length === 2, "job asked and stopped");
				await quiet(300);
				expect(plans).toHaveLength(1);
				await speak("siguiente");
				await shown();
				heard("siguiente", lesson);
				none(controls);
				await neverMind();
				// A typed watch after a failed lesson is set, never planned.
				posted.length = plans.length = 0;
				await failedFirst(lesson);
				appeared = false;
				await typed(watchWords);
				await until(() => !element("watch").hidden, "typed watch set");
				await quiet();
				expect(plans).toHaveLength(1);
				// And any other words replace the lesson.
				await typed(apple);
				await ran(apple);
				expect(element("watch").hidden).toBe(true);
				element("stop").click();
				return;
			}
			if (mode === "lessonTypedJob") {
				const posted = (agentJobs = []) as string[];
				/** Shown like any other words: no job, no input, no card. */
				const taught = async (words: string) => {
					await until(
						() => plans.at(-1)?.task.includes(words) === true,
						`planned with the lesson: ${words}`,
						6000,
					);
					await shown();
					await quiet();
					heard(words, lesson);
					expect(posted).toEqual([]);
				};
				const teach =
					browser.document.querySelector<
						InstanceType<typeof browser.HTMLInputElement>
					>("#teach")!;
				// A step on the screen, in both languages and for other agents.
				await speak(lesson);
				await shown();
				for (const words of [
					"Tell Claude Code to sort the photos",
					"No, Codex: empty the pear folder",
					"Lass Codex den Ordner aufräumen",
				]) {
					await typed(words);
					await taught(words);
				}
				await neverMind();
				// Before the first reply.
				const held = (holdLesson = Promise.withResolvers<void>());
				let before = plans.length;
				await speak(lesson);
				await until(() => plans.length === before + 1, "first plan held");
				await typed("Have Claude rename the pear folder");
				await quiet();
				expect(plans).toHaveLength(before + 1);
				expect(posted).toEqual([]);
				holdLesson = undefined;
				held.resolve();
				await taught("Have Claude rename the pear folder");
				await neverMind();
				// After a first plan that failed.
				await failedFirst(lesson);
				before = plans.length;
				await typed("Ask Claude Code to tidy the downloads");
				await until(
					() => element("caption").textContent === heldText,
					"held",
					6000,
				);
				await quiet();
				expect(plans).toHaveLength(before);
				expect(posted).toEqual([]);
				await neverMind();
				// While muted, which keeps the lesson.
				await speak(lesson);
				await shown();
				element("mute").click();
				await quiet(100);
				before = plans.length;
				await typed("Get Codex to file the receipts");
				await until(() => plans.length > before, "planned while muted", 6000);
				await taught("Get Codex to file the receipts");
				element("mute").click();
				const muted = recognizer;
				audio();
				await until(() => recognizer !== muted, "speech starts again");
				utterance = 0;
				deaf = undefined;
				await neverMind();
				// With Teach me on, for a request that declared nothing.
				teach.checked = true;
				await speak(lesson);
				await shown();
				await typed("Tell Codex to archive the notes");
				await taught("Tell Codex to archive the notes");
				await neverMind();
				teach.checked = false;
				expect(inputs).toHaveLength(0);
				expect(calls("approve")).toBe(0);
				// Their own way out, then the same kind of request is one job.
				await typed("Ask Codex to tidy the folder");
				await until(() => posted.length === 1, "ordinary job", 6000);
				await Bun.sleep(400);
				expect(posted).toEqual(["start"]);
				element("stop").click();
				return;
			}
			if (mode === "lessonHeldStart") {
				// An ordinary request that got no reply reads like a lesson that got
				// none: a job asked next is held, and nothing is done for either.
				const posted = (agentJobs = []) as string[];
				const german = language === "de-DE";
				const notice = german
					? "Nichts wurde übergeben. Deine letzte Anfrage blieb ohne Antwort und wollte vielleicht etwas gezeigt bekommen. Sag „vergiss es“ oder drücke Stopp und frag dann noch einmal."
					: heldText;
				const label = german
					? "Freigabe aktiv · Erst abbrechen"
					: "Sharing · Cancel first";
				const labels = new Set<string | null>();
				/** Commands asked for, not those only classified. */
				const asks = () =>
					ipc.mock.calls.filter(
						([channel, value]) =>
							channel === "mac-assist:handoff" &&
							!(value as { classify?: boolean }).classify,
					).length;
				const held = async (say: () => Promise<void>, wait = 1900) => {
					const asked = plans.length;
					const continues = calls("continue");
					const handoffs = calls("handoff");
					const before = asks();
					await say();
					await until(
						() =>
							calls("handoff") > handoffs &&
							element("caption").textContent === notice,
						"held",
						6000,
					);
					expect(element("continue").hidden).toBe(true);
					element("continue").click();
					// Past the slow capture and the caption's own timer.
					await quiet(wait);
					expect(plans).toHaveLength(asked);
					expect(posted).toEqual([]);
					expect(calls("continue")).toBe(continues);
					expect(asks()).toBe(before + 1);
					expect(calls("end")).toBe(0);
					expect(element("caption").textContent).toBe(notice);
					expect(element("caption").dataset.finished).toBeUndefined();
					labels.add(element("label").textContent);
				};
				for (const send of german ? [typed] : [typed, speak]) {
					for (const takeover of german ? ["key"] : ["click", "key"]) {
						const asked = plans.length;
						slowCapture = 1500;
						await speak(pear);
						await until(() => slowCapture === 0, "first capture in flight");
						// Click away from the Control Mac panel, or press a regular key.
						inputMonitor.write(
							takeover === "click" ? "click 32 32\n" : "input\n",
						);
						await until(
							() =>
								element("label").textContent?.startsWith(
									german ? "Pausiert" : "Paused",
								) === true,
							`${takeover} takeover`,
						);
						await held(() => send(jobWords));
						await held(() => send(jobWords), 400);
						await send(german ? "vergiss es" : "never mind");
						await until(
							() =>
								element("label").textContent ===
								(german ? "Abgebrochen · Hört zu" : "Cancelled · Listening"),
							"cancelled",
						);
						await send(jobWords);
						await until(() => posted.length === 1, "fresh job", 6000);
						await quiet();
						expect(posted.splice(0)).toEqual(["start"]);
						expect(plans).toHaveLength(asked);
					}
				}
				expect([...labels]).toEqual([label]);
				if (german) return;

				for (const send of [typed, speak]) {
					await failedFirst(pear);
					await held(() => send(jobWords));
					await neverMind();
				}
				// Muted, where only typing is left.
				await failedFirst(pear);
				element("mute").click();
				await quiet(100);
				await held(() => typed(jobWords));
				const muted = recognizer;
				element("mute").click();
				audio();
				await until(() => recognizer !== muted, "speech starts again");
				utterance = 0;
				deaf = undefined;
				await neverMind();
				// After their own way out, the same words are one job.
				await speak(jobWords);
				await until(() => posted.length === 1, "ordinary job", 6000);
				await quiet();
				expect(posted).toEqual(["start"]);
				// Stop is a way out too.
				await failedFirst(pear);
				posted.length = 0;
				await held(() => typed(jobWords));
				element("stop").click();
				await Bun.sleep(400);
				expect(posted).toEqual([]);
				expect(inputs).toHaveLength(0);
				return;
			}
			if (mode === "lessonIdleCommand") {
				const posted = (agentJobs = []) as string[];
				const status = "What is Codex doing?";
				const stop = "Stop Codex";
				const pear = "Open the pear folder";
				const label = () => element("label").textContent ?? "";
				const caption = () => element("caption").textContent ?? "";
				const note = () =>
					element("stop-note").hidden
						? ""
						: element("stop-note").querySelector("span")!.textContent;
				const showJob = () =>
					browser.document.querySelector<
						InstanceType<typeof browser.HTMLButtonElement>
					>("#open-job")!;
				const typed = async (text: string) => {
					const field =
						browser.document.querySelector<
							InstanceType<typeof browser.HTMLInputElement>
						>("#correction")!;
					element("revise").click();
					await until(() => !field.hidden, "correction opens");
					field.value = text;
					for (const type of ["keydown", "keyup"])
						field.dispatchEvent(
							new browser.KeyboardEvent(type, { key: "Enter", bubbles: true }),
						);
					await until(() => field.hidden, "correction sent");
					await Bun.sleep(50);
				};
				/** Says each command and keeps all their answers back. */
				const ask = async (
					...said: [(words: string) => Promise<unknown>, string][]
				) => {
					jobHolds = [];
					posted.length = 0;
					for (const [index, [send, words]] of said.entries()) {
						await send(words);
						await until(
							() => jobHolds!.length === index + 1,
							`${words} out`,
							6000,
						);
					}
					const replies = [...jobHolds!];
					jobHolds = undefined;
					return replies;
				};
				const cough = async (text = "", length = 40) => {
					const end = await beginSpeech();
					await Bun.sleep(length);
					await end(text);
					await Bun.sleep(150);
				};
				const nothingSent = () => {
					expect(plans).toHaveLength(0);
					untouched();
				};
				/** Released one by one; the newest request's answer is shown. */
				const release = async (
					replies: ReturnType<typeof Promise.withResolvers<void>>[],
				) => {
					for (const reply of replies) {
						reply.resolve();
						await Bun.sleep(150);
					}
				};
				const answered = async (text = agentAnswer) => {
					await until(() => caption() === text, `answered: ${text}`);
					await Bun.sleep(600);
					expect(caption()).toBe(text);
					nothingSent();
				};

				// A job that just ran to its end, with nothing waiting behind it.
				for (const send of [typed, speak]) {
					for (const [noise, length] of [
						["", 40],
						["[cough]", 40],
						["*sneeze* (door slams)", 1500],
						["...", 0],
					] as const) {
						const replies = await ask([send, status]);
						await cough(noise, length);
						await release(replies);
						await answered();
						expect(posted).toEqual(["status"]);
					}
					// Several sounds, and one still open as the answer arrives.
					let replies = await ask([send, status]);
					await cough();
					await cough("[tap]");
					const end = await beginSpeech();
					await release(replies);
					await answered();
					await end("");
					await Bun.sleep(300);
					await answered();
					expect(posted).toEqual(["status"]);
				}

				// Sounds that overlap, their empty finals in either order.
				for (const reversed of [false, true]) {
					const replies = await ask([speak, status]);
					const ends = [await beginSpeech(), await beginSpeech()];
					if (reversed) ends.reverse();
					await ends[0]!("");
					await release(replies);
					await ends[1]!("");
					await answered();
					expect(posted).toEqual(["status"]);
				}

				// Two out, answered in either order, and the newest is told.
				for (const reversed of [false, true]) {
					const replies = await ask([speak, status], [typed, status]);
					if (reversed) replies.reverse();
					await cough();
					replies.shift()!.resolve();
					await cough();
					await release(replies);
					await answered();
					expect(posted).toEqual(["status", "status"]);
				}

				// A refused stop is told as it is without the sound.
				const refusal = "Codex may not have been stopped: one\nRefused.";
				for (const send of [typed, speak]) {
					agentStop = Promise.resolve({
						text: refusal,
						stops: { failed: [{ job: "one", text: refusal }], stopped: [] },
					});
					const replies = await ask([send, stop]);
					await cough();
					await release(replies);
					await answered(refusal);
					expect(note()).toBe("");
					expect(posted).toEqual(["stop"]);
					// A job that can be shown keeps its button.
					agentStop = Promise.resolve({ text: "Codex took it.", job: "two" });
					const job = await ask([send, stop]);
					await cough();
					await release(job);
					await answered("Codex took it.");
					expect(showJob().hidden).toBe(false);
					agentStop = undefined;
				}

				// Taken over by the keyboard or the pointer, then the sound.
				for (const event of ["move\n", "input\n", "click 32 32\n"]) {
					const replies = await ask([speak, status]);
					inputMonitor.write(event);
					await Bun.sleep(150);
					await cough();
					await release(replies);
					await answered();
				}

				// Their own way out still drops the answer.
				for (const words of ["never mind", "vergiss es"]) {
					const replies = await ask([speak, status]);
					await cough();
					await speak(words);
					await until(() => label() === "Cancelled · Listening", "cancelled");
					await release(replies);
					await Bun.sleep(400);
					expect(caption()).not.toBe(agentAnswer);
					expect(posted).toEqual(["status"]);
					nothingSent();
				}

				// A new request after the sound takes the caption, asked once.
				let replies = await ask([speak, status]);
				await cough();
				await speak(pear);
				await until(() => plans.length === 1, "new request planned", 6000);
				await release(replies);
				await Bun.sleep(400);
				expect(caption()).not.toBe(agentAnswer);
				expect(plans.map(({ task }) => task)).toEqual([pear]);
				expect(posted).toEqual(["status"]);
				await neverMind();
				plans.length = 0;
				inputs.length = 0;

				// A replacement dropped before the first plan, then a command.
				for (const send of [typed, speak]) {
					holdLesson = Promise.withResolvers<void>();
					const held = holdLesson;
					await speak(apple);
					await until(() => plans.length === 1, "plan held");
					await speak("Open the Codex settings");
					jobHolds = [];
					posted.length = 0;
					await send(status);
					holdLesson = undefined;
					held.resolve();
					await until(() => jobHolds?.length === 1, "status out", 6000);
					replies = [...jobHolds!];
					jobHolds = undefined;
					expect(caption()).toContain("Please ask again.");
					const lost = caption();
					await cough();
					expect(caption()).toBe(lost);
					await release(replies);
					await until(
						() => caption() === `${lost} ${agentAnswer}`,
						"notice and answer",
					);
					await Bun.sleep(400);
					expect(plans.map(({ task }) => task)).toEqual([apple]);
					expect(inputs).toHaveLength(0);
					expect(posted).toEqual(["status"]);
					plans.length = 0;
				}

				// With nothing out, an unheard sound still asks for a repeat.
				await cough();
				await until(
					() => caption().startsWith("I couldn't make out"),
					"asked to repeat",
				);

				// Stop ends it all.
				const approved = calls("approve");
				replies = await ask([typed, status]);
				await cough();
				await speak("stop");
				await until(() => calls("end") === 1, "stopped");
				await release(replies);
				await Bun.sleep(400);
				expect(caption()).not.toBe(agentAnswer);
				expect(inputs).toHaveLength(0);
				expect(calls("approve")).toBe(approved);
				return;
			}
			if (mode === "lessonWaitingInput" || mode === "lessonEmptyFinal") {
				const posted = (agentJobs = []) as string[];
				const label = () => element("label").textContent ?? "";
				const paused = () => label().startsWith("Paused");
				/** A task with one or two commands out, its first reply still held. */
				const ask = async (
					send: (words: string) => Promise<unknown>,
					two: boolean,
				) => {
					inputs.length = plans.length = posted.length = 0;
					jobHolds = [];
					const held = (holdLesson = Promise.withResolvers<void>());
					await speak(apple);
					await until(() => plans.length === 1, "plan held");
					await send("What is Codex doing?");
					const release = () => {
						holdLesson = undefined;
						held.resolve();
					};
					if (!two) return release;
					// The second is said once the first reply is in, and it is out.
					release();
					await until(() => jobHolds!.length === 1, "first out", 6000);
					await send("Stop Codex");
					await until(() => jobHolds!.length === 2, "second out");
					return () => {};
				};
				const answer = async (reversed = false) => {
					await until(() => jobHolds!.length > 0, "command out", 6000);
					const order = [...jobHolds!];
					jobHolds = undefined;
					if (reversed) order.reverse();
					for (const job of order) {
						job.resolve();
						await Bun.sleep(150);
					}
				};
				const nothingSent = () => {
					expect(inputs).toHaveLength(0);
					expect(element("review").hidden).toBe(true);
				};
				const finished = async () => {
					await ran(apple);
					if (!acts) element("allow").click();
					await says("The apple is selected.");
					await Bun.sleep(200);
					expect(inputs).toHaveLength(1);
					expect(plans.every((plan) => plan.task === apple)).toBe(true);
				};
				if (mode === "lessonEmptyFinal") {
					for (const [send, two, reversed, event, when] of [
						[speak, false, false, "", "before"],
						[typed, false, false, "move\n", "before"],
						[speak, true, true, "", "between"],
						[typed, true, false, "move\n", "after-onset"],
						[speak, false, false, "input\n", "before"],
						[typed, false, false, "click 32 32\n", "before"],
						[typed, true, true, "input\n", "continue"],
						[speak, true, true, "", "cancel"],
						[typed, true, false, "", "stop"],
					] as const) {
						(await ask(send, two))();
						await until(
							() => jobHolds!.length === (two ? 2 : 1),
							"commands out",
						);
						const replies = [...jobHolds!];
						jobHolds = undefined;
						if (reversed) replies.reverse();
						const manual = event !== "" && event !== "move\n";
						if (event) {
							inputMonitor.write(event);
							await until(paused, "takeover");
						}
						await Bun.sleep(when === "after-onset" ? 700 : 150);
						const end = await beginSpeech();
						if (when === "between") {
							replies.shift()!.resolve();
							await Bun.sleep(800);
							nothingSent();
						}
						if (when === "after-onset") {
							for (const reply of replies.splice(0)) reply.resolve();
							await Bun.sleep(150);
						}
						await end("");
						if (when !== "after-onset") {
							await Bun.sleep(800);
							nothingSent();
							expect(plans).toHaveLength(1);
							expect(element("continue").hidden).toBe(!(acts && manual));
						}
						if (when === "continue" && acts) {
							element("continue").click();
							await until(() => element("continue").hidden, "continued");
							nothingSent();
						}
						if (when === "cancel") {
							await speak("never mind");
							await until(
								() => label() === "Cancelled · Listening",
								"cancelled",
							);
						}
						if (when === "stop") {
							await speak("stop");
							await until(() => calls("end") === 1, "stopped");
						}
						for (const [index, reply] of replies.entries()) {
							reply.resolve();
							if (index < replies.length - 1) {
								await Bun.sleep(800);
								nothingSent();
							}
						}
						expect(posted).toEqual(two ? ["status", "stop"] : ["status"]);
						if (when === "cancel" || when === "stop") {
							await Bun.sleep(700);
							nothingSent();
							expect(plans).toHaveLength(1);
						} else if (event && !acts) {
							await until(
								() => label().startsWith("Paused task cancelled"),
								"card mode explains takeover",
							);
							expect(element("caption").textContent).toBe(agentAnswer);
							nothingSent();
						} else {
							if (manual && when !== "continue") {
								await says(agentAnswer);
								await Bun.sleep(700);
								nothingSent();
								expect(element("continue").hidden).toBe(false);
								element("continue").click();
							}
							await finished();
						}
					}
					return;
				}
				const events = ["move\n", "input\n", "click 32 32\n"] as const;
				for (const event of events)
					for (const [send, two, reversed, early] of [
						[speak, false, false, false],
						[typed, false, false, true],
						[speak, true, true, false],
						[typed, true, false, false],
					] as const) {
						const release = await ask(send, two);
						if (!early) release();
						// Nothing is asked of the agent before the first reply.
						if (!early)
							await until(
								() => jobHolds!.length === (two ? 2 : 1),
								"out",
								6000,
							);
						inputMonitor.write(event);
						await until(paused, `paused by ${event.trim()}`);
						const manual = event !== "move\n";
						expect(element("continue").hidden).toBe(!(acts && manual));
						if (early) release();
						await answer(reversed);
						if (acts && !manual) {
							await finished();
							continue;
						}
						await until(
							() => element("caption").textContent === "Codex has the job.",
							"command answered",
						);
						// Longer than a still pointer waits before going on.
						await Bun.sleep(900);
						nothingSent();
						expect(posted).toEqual(two ? ["status", "stop"] : ["status"]);
						if (!acts) {
							expect(label()).toStartWith("Paused task cancelled");
							continue;
						}
						expect(paused()).toBe(true);
						element("continue").click();
						await finished();
					}
				// A pointer that keeps moving keeps holding after the answer.
				if (acts) {
					const release = await ask(speak, false);
					release();
					await until(() => jobHolds!.length === 1, "out", 6000);
					inputMonitor.write("move\n");
					await until(paused, "moving");
					const moving = setInterval(() => inputMonitor.write("move\n"), 100);
					try {
						await answer();
						await Bun.sleep(900);
						nothingSent();
						expect(paused()).toBe(true);
					} finally {
						clearInterval(moving);
					}
					await finished();
					// Quiet again before the answer, then moved again.
					const again = await ask(typed, false);
					again();
					await until(() => jobHolds!.length === 1, "out", 6000);
					inputMonitor.write("move\n");
					await until(paused, "first move");
					await until(() => !paused(), "still pointer");
					inputMonitor.write("input\n");
					await until(() => !element("continue").hidden, "then a key");
					await answer();
					await Bun.sleep(600);
					nothingSent();
					element("continue").click();
					await finished();
					// Continue pressed before the answer.
					const early = await ask(speak, false);
					early();
					await until(() => jobHolds!.length === 1, "out", 6000);
					inputMonitor.write("input\n");
					await until(() => !element("continue").hidden, "key");
					element("continue").click();
					await until(() => element("continue").hidden, "continued");
					await answer();
					await finished();
				}
				// Never mind and Stop leave nothing to come back.
				for (const off of ["never mind", "stop"] as const) {
					const release = await ask(speak, false);
					release();
					await until(() => jobHolds!.length === 1, "out", 6000);
					inputMonitor.write("input\n");
					await until(paused, "held");
					if (off === "stop") element("stop").click();
					else {
						await speak(off);
						await until(() => label() === "Cancelled · Listening", off);
					}
					element("continue").click();
					await answer();
					// Idle: nothing waits, so input pauses nothing.
					inputMonitor.write("input\n");
					inputMonitor.write("move\n");
					await Bun.sleep(900);
					expect(paused()).toBe(false);
					nothingSent();
					expect(plans).toHaveLength(1);
				}
				return;
			}
			if (mode === "lessonTypedRunning") {
				const posted = (agentJobs = []) as string[];
				/** The task still at its first plan while the words are typed. */
				const during = async (words: string[]) => {
					const held = (holdLesson = Promise.withResolvers<void>());
					await speak(apple);
					await until(() => plans.length > 0, "plan held");
					for (const said of words) await typed(said);
					holdLesson = undefined;
					held.resolve();
				};
				/** The status line once the task that went on has ended. */
				const idle = (text = "Listening") =>
					expect(element("label").textContent).toBe(text);
				await during(["What is Codex doing?"]);
				await until(() => posted.length === 1, "status during a task");
				await ran(apple);
				expect(plans.every(({ task }) => task === apple)).toBe(true);
				if (!acts) element("allow").click();
				await says("The apple is selected.");
				expect(inputs).toHaveLength(1);
				idle();
				// A new job leaves the task on the screen alone, and is posted once.
				inputs.length = plans.length = posted.length = 0;
				await during(["Ask Codex to tidy the folder"]);
				await until(() => posted.length === 1, "job during a task");
				await ran(apple);
				expect(plans.every(({ task }) => task === apple)).toBe(true);
				if (!acts) element("allow").click();
				await says("The apple is selected.");
				expect(inputs).toHaveLength(1);
				expect(posted).toEqual(["start"]);
				if (!acts) {
					// With a card open: it is withdrawn and asked again, never answered.
					inputs.length = plans.length = posted.length = 0;
					await speak(apple);
					await until(() => !element("review").hidden, "card");
					const approved = calls("approve");
					await typed("Stop Codex");
					await until(() => posted.length === 1, "stop with a card open");
					await until(() => !element("review").hidden, "asked again");
					await Bun.sleep(200);
					expect(calls("approve")).toBe(approved);
					expect(inputs).toHaveLength(0);
					element("allow").click();
					await says("The apple is selected.");
					expect(inputs).toHaveLength(1);
				}
				// The first plan is lost to the correction: the command is still taken
				// and the task still goes on.
				inputs.length = plans.length = posted.length = 0;
				const lost = (holdLesson = Promise.withResolvers<void>());
				await speak(apple);
				await until(() => plans.length === 1, "plan held");
				await typed("Stop Codex");
				holdLesson = undefined;
				rejectHeld = true;
				lost.resolve();
				await until(() => posted.length === 1, "stop after a lost plan");
				await ran(apple);
				expect(plans.every(({ task }) => task === apple)).toBe(true);
				if (!acts) element("allow").click();
				await says("The apple is selected.");
				expect(posted).toEqual(["stop"]);
				expect(inputs).toHaveLength(1);
				// Muted: a command is still taken, and nothing listens again.
				inputs.length = plans.length = posted.length = 0;
				element("mute").click();
				await typed("What is Codex doing?");
				await until(() => posted.length === 1, "status while muted");
				await Bun.sleep(200);
				expect(inputs).toHaveLength(0);
				expect(plans).toHaveLength(0);
				expect(element("mute").getAttribute("aria-pressed")).toBe("true");
				element("mute").click();
				/** Goes on after a typed command, with its new plan still held. */
				const resumed = async (start: () => Promise<void>) => {
					inputs.length = plans.length = posted.length = 0;
					const first = (holdLesson = Promise.withResolvers<void>());
					await start();
					await until(() => plans.length === 1, "plan held");
					await typed("What is Codex doing?");
					const again = (holdLesson = Promise.withResolvers<void>());
					first.resolve();
					await until(() => plans.length === 2, "task goes on");
					return () => {
						holdLesson = undefined;
						again.resolve();
					};
				};
				const finished = async () => {
					await ran(apple);
					if (!acts) element("allow").click();
					await says("The apple is selected.");
					expect(inputs).toHaveLength(1);
				};
				// A typed task goes on while muted, and says it is still muted.
				element("mute").click();
				(await resumed(() => typed(apple)))();
				await finished();
				idle("Muted · Screen shared");
				element("mute").click();
				// A second command while it goes on: one input, one final status.
				const release = await resumed(() => speak(apple));
				await typed("Stop Codex");
				release();
				await finished();
				idle();
				expect(posted).toEqual(["status", "stop"]);
				// Newer spoken words keep their own status.
				const free = await resumed(() => speak(apple));
				await speak("stop watching");
				free();
				await finished();
				await Bun.sleep(300);
				idle("Listening");
				// A task that fails after going on does not stay at work.
				inputs.length = plans.length = posted.length = 0;
				const broken = (holdLesson = Promise.withResolvers<void>());
				await speak(apple);
				await until(() => plans.length === 1, "plan held");
				await typed("What is Codex doing?");
				planFails = true;
				holdLesson = undefined;
				broken.resolve();
				const failed = calls("done");
				await until(() => calls("done") > failed, "failed task ends");
				await Bun.sleep(300);
				expect(plans).toHaveLength(2);
				idle();
				expect(inputs).toHaveLength(0);
				// No reply came, so drop it before the next request.
				await neverMind();
				// Any other words still replace the task, with what it had done.
				inputs.length = plans.length = posted.length = 0;
				const held = (holdLesson = Promise.withResolvers<void>());
				await speak(pear);
				await until(() => plans.length === 1, "plan held");
				await openBox();
				const other = "Open the Codex settings";
				await send(other);
				holdLesson = undefined;
				held.resolve();
				await ran(other);
				expect(plans.map(({ task }) => task)).toEqual([pear, other]);
				expect(posted).toEqual([]);
				element("stop").click();
				return;
			}
			if (mode === "lessonBlocked") {
				// A reply that arrives after "never mind" changes nothing.
				const held = (holdLesson = Promise.withResolvers<void>());
				await speak(lesson);
				await until(() => plans.length === 1, "first plan held");
				await neverMind();
				holdLesson = undefined;
				held.resolve();
				await quiet();
				// A blocked control was answered, so later words stand alone.
				const before = calls("done");
				await speak("Open the vault");
				await until(() => calls("done") > before, "blocked");
				untouched();
				await speak(apple);
				await ran(apple);
				element("stop").click();
				return;
			}
			if (mode === "lessonGone") {
				await failedFirst(lesson);
				slowCapture = 1500;
				await speak("next");
				await Bun.sleep(100);
				const before = plans.length;
				microphone.dispatchEvent(new Event("ended"));
				await Bun.sleep(1700);
				expect(plans).toHaveLength(before);
				untouched();
				return;
			}
			if (mode === "lessonCapture") {
				for (const said of [
					["next"],
					["weiter"],
					["次へ"],
					["a", "siguiente"],
				]) {
					const before = plans.length;
					slowCapture = 1500;
					await speak(lesson);
					await Bun.sleep(100);
					for (const words of said) await speak(words);
					await shown();
					await quiet();
					for (const { task } of plans.slice(before))
						expect(task).toStartWith(lesson);
					heard(said.at(-1)!, lesson);
					await neverMind();
				}
				// Stop before the model was asked: nothing is planned or sent.
				const before = plans.length;
				slowCapture = 1500;
				await speak(lesson);
				await Bun.sleep(100);
				element("stop").click();
				await Bun.sleep(1700);
				expect(plans).toHaveLength(before);
				untouched();
				return;
			}
			if (mode === "lessonLateStop") {
				const posted = (agentJobs = []) as string[];
				const note = () => element("stop-note");
				const noted = () => note().querySelector("span")!.textContent;
				const caption = () => element("caption").textContent;
				const failed = (why: string) =>
					`Codex may not have been stopped: delete the apple file\n${why}`;
				let held = Promise.withResolvers<{
					text: string;
					stops?: StopOutcome;
				}>();
				/** Says "Stop Codex" and holds its answer back. */
				const stopOut = async () => {
					held = Promise.withResolvers();
					agentStop = held.promise;
					const before = posted.length;
					await speak("Stop Codex");
					await until(() => posted.length === before + 1, "stop sent");
					agentStop = undefined;
					return async (text: string, unstopped?: true) => {
						held.resolve(unstopped ? refusedStop(text) : { text });
						await Bun.sleep(100);
					};
				};
				// A newer question keeps its answer, and the stop has its own line.
				let answer = await stopOut();
				agentAnswer = "Codex is working on it: delete the apple file";
				await speak("What is Codex doing?");
				await until(() => caption() === agentAnswer, "answered at once");
				await answer(failed("The request was refused."), true);
				expect(note().hidden).toBe(false);
				expect(noted()).toBe(failed("The request was refused."));
				expect(caption()).toBe(agentAnswer);
				note().querySelector("button")!.click();
				expect(note().hidden).toBe(true);
				// A confirmed stop says nothing late.
				answer = await stopOut();
				await speak("What is Codex doing?");
				await answer("Stopping Codex.");
				expect(note().hidden).toBe(true);
				expect(caption()).toBe(agentAnswer);
				// An answer nobody spoke over stays in the caption, and only there.
				answer = await stopOut();
				await answer(failed("Tedix did not answer."), true);
				await until(
					() => caption() === failed("Tedix did not answer."),
					"on-time stop answer",
				);
				expect(note().hidden).toBe(true);
				// A newer action is planned at once and carried out once.
				answer = await stopOut();
				const before = plans.length;
				await speak(apple);
				await until(() => plans.length === before + 1, "planned at once");
				await answer(failed("Tedix did not answer."), true);
				expect(noted()).toBe(failed("Tedix did not answer."));
				await carriedOut(apple);
				expect(plans).toHaveLength(before + 1);
				expect(note().hidden).toBe(false);
				expect(posted).toEqual([
					"stop",
					"status",
					"stop",
					"status",
					"stop",
					"stop",
				]);
				note().querySelector("button")!.click();
				await neverMind();
				// Refused while still the newest, with a task on its card: the note
				// keeps it while the task goes on.
				if (!acts) {
					const asked = plans.length;
					await speak(apple);
					await until(
						() => !element("review").hidden,
						"task on its card",
						6000,
					);
					answer = await stopOut();
					await answer(failed("Tedix did not answer."), true);
					await until(() => plans.length > asked + 1, "task goes on", 6000);
					expect(noted()).toBe(failed("Tedix did not answer."));
					expect(note().hidden).toBe(false);
					posted.pop();
					note().querySelector("button")!.click();
					await neverMind();
				}
				// Muted, it is still shown.
				answer = await stopOut();
				element("mute").click();
				await answer(failed("Tedix did not answer."), true);
				expect(noted()).toBe(failed("Tedix did not answer."));
				note().querySelector("button")!.click();
				element("mute").click();
				// Muting reset the recognizer; a quiet frame starts its successor.
				const muted = recognizer;
				audio();
				await until(() => recognizer !== muted, "speech starts again");
				utterance = 0;
				// A confirmed retry takes back the warning of that job alone, even
				// with the same words for both.
				const line = failed("The request was refused.");
				for (const job of ["one", "two"]) {
					await stopOut();
					await speak("What is Codex doing?");
					held.resolve({
						text: line,
						stops: { failed: [{ job, text: line }], stopped: [] },
					});
					await Bun.sleep(100);
				}
				expect(noted()).toBe(`${line}\n${line}`);
				await stopOut();
				held.resolve({
					text: "Stopping Codex.",
					stops: { failed: [], stopped: ["one"] },
				});
				await Bun.sleep(100);
				expect(noted()).toBe(line);
				note().querySelector("button")!.click();
				// After the session ends nothing more is shown.
				answer = await stopOut();
				element("stop").click();
				await answer(failed("Tedix did not answer."), true);
				expect(note().hidden).toBe(true);
				return;
			}
			if (mode === "lessonDeclared") {
				for (const reply of ["blocked", "wait"] as const)
					for (const said of ["next", "weiter"]) {
						declares = reply;
						const before = plans.length;
						await speak(lesson);
						await until(() => plans.length === before + 1, "declared");
						await Bun.sleep(200);
						declares = undefined;
						await speak(said);
						await shown();
						await quiet();
						for (const { task } of plans.slice(before))
							expect(task).toStartWith(lesson);
						await neverMind();
					}
				await speak(apple);
				await carriedOut(apple);
				element("stop").click();
				return;
			}
			if (mode === "lessonJob") {
				const posted = (agentJobs = []) as string[];
				await speak(lesson);
				await shown();
				for (const said of [
					"Ask Codex to delete the apple file",
					"No, ask Codex to delete the apple file",
				]) {
					const before = plans.length;
					await speak(said);
					await until(() => plans.length > before, "shown instead");
					await shown();
					await quiet();
					expect(plans.at(-1)?.task).toStartWith(lesson);
				}
				expect(posted).toEqual([]);
				// Asking after a job and stopping it send the Mac nothing.
				await speak("What is Codex doing?");
				await until(() => posted.length === 1, "job asked after");
				await speak("Stop Codex");
				await until(() => posted.length === 2, "job stopped");
				await quiet();
				expect(posted).toEqual(["status", "stop"]);
				await neverMind();
				await speak("Ask Codex to delete the apple file");
				await until(() => posted.length === 3, "job posted");
				expect(posted.at(-1)).toBe("start");
				element("stop").click();
				return;
			}
			if (mode === "lessonWatch") {
				const watch = async () => {
					appeared = false;
					await speak("When the pear appears, click the pear");
					await until(() => !element("watch").hidden, "watching");
					await Bun.sleep(100);
					await speak(lesson);
					await shown();
				};
				const seen = async () => {
					appeared = true;
					await until(() => element("watch").hidden, "pear seen", 6000);
				};
				// Calling the lesson off calls off what waited for its end.
				await watch();
				looks.push("failed");
				planFails = true;
				await speak("next");
				await until(() => calls("done") > 0 && !planFails, "plan failed");
				await seen();
				await neverMind();
				await quiet(600);
				// The look at the screen is still out when the pear appears.
				await watch();
				const before = looked;
				looks.push("late");
				await speak("next");
				await until(() => looked > before, "look held");
				await seen();
				await quiet(600);
				lateLook.resolve();
				await shown();
				// The look and the new plan both fail.
				looks.push("failed");
				planFails = true;
				const failed = calls("done");
				await speak("weiter");
				await until(() => calls("done") > failed, "lesson plan failed");
				await quiet(600);
				// The lesson is still there, and what waited runs after its end.
				await speak("次へ");
				await shown();
				await quiet();
				expect(plans.at(-1)?.task).toStartWith(lesson);
				lessonDone = true;
				element("next").click();
				await carriedOut("click the pear");
				element("stop").click();
				return;
			}
			await speak(lesson);
			await pointedAt(1);
			looks.push("failed");
			await speak("next");
			await pointedAt(2);
			looks.push("blocked");
			await speak("weiter");
			await pointedAt(3);
			// More words arrive while the look is still out, and it fails late.
			looks.push("late", "blocked");
			await speak("siguiente");
			await until(() => looked === 4, "late look asked");
			await speak("no, el otro");
			await pointedAt(4);
			lateLook.resolve();
			// The look and the new plan both fail: the lesson is still not over.
			looks.push("failed");
			planFails = true;
			await speak("次へ");
			await until(() => calls("done") === 5, "lesson plan failed");
			await speak("ahora");
			await pointedAt(6);
			element("next").click();
			await pointedAt(7);
			const beforeLook = looked;
			looks.push("done");
			await speak("The step is done");
			await until(() => looked > beforeLook, "spoken completion was checked");
			await pointedAt(8);
			expect(plans[7]?.task).toBe(plans[6]?.task);
			for (const { task } of plans) expect(task).toStartWith(lesson);
			expect(plans[3]?.task).toContain("no, el otro");
			untouched();
			// Their own way out, after which a request is carried out as usual.
			await speak("never mind");
			await until(
				() => element("label").textContent === "Cancelled · Listening",
				"lesson cancelled",
			);
			await speak(apple);
			if (acts) {
				await until(() => inputs.length === 1, "ordinary request runs");
				expect(plans.at(-1)?.task).toBe(apple);
			} else {
				await until(() => !element("review").hidden, "ordinary request asks");
				expect(plans.at(-1)?.task).toBe(apple);
				expect(inputs).toHaveLength(0);
			}
			element("stop").click();
			return;
		}

		if (mode === "voiceDraft") {
			await say(started(1), words("partial", 1, draft));
			await Bun.sleep(150);
			audio();
			await until(() => calls("done") === 1, "draft reaches the held edit");
			expect(plans.filter(({ task }) => task === draft)).toHaveLength(3);
			expect(inputs.map(({ action }) => action)).toEqual([
				"open_app",
				"scroll",
			]);
			expect(element("review").hidden).toBe(true);

			await say(words("partial", 1, revised));
			audio();
			await until(
				() => plans.at(-1)?.task === revised,
				"revised partial in flight",
			);
			const stale = plans.at(-1)!;
			audio(0.1);
			await until(() => stale.signal?.aborted === true, "speech pauses draft");
			await say(words("final", 1, final));
			revisedPlan.resolve();
			await until(() => inputs.length === 3, "final edit");
			expect(
				plans.find(({ task }) => task === final)?.steps.join("\n"),
			).toEqual(expect.stringMatching(/Open Safari[\s\S]*Scroll at /));
			expect(inputs.slice(2)).toMatchObject([
				{ action: "type", text: "apple", window: 32 },
			]);
			expect(element("review").hidden).toBe(true);
			return;
		}

		// Stable has no task approval yet; a partial cannot start one.
		await say(started(1), words("partial", 1, pear));
		await Bun.sleep(310);
		audio();
		expect(plans).toHaveLength(0);
		expect(calls("planStep")).toBe(0);
		await say(words("final", 1, pear));
		await until(() => plans.some(({ task }) => task === pear), "pear plan");
		expect(calls("planStep")).toBe(1);
		expect(inputs).toEqual([]);
		await say(started(1));
		expect(plans[0]?.signal?.aborted).toBe(false);

		// A correction replaces the in-flight plan. Deliver the old final again
		// after the new onset, and return the old model response after cancellation.
		await say(started(2), words("partial", 2, "..."));
		expect(plans[0]?.signal?.aborted).toBe(false);
		await say(words("partial", 2, apple), words("final", 1, pear));
		await until(
			() =>
				element("label").textContent?.includes("I heard more speech") === true,
			"old plan interrupted",
		);
		// Its reply is still read, for whether it was a lesson, and sends nothing.
		expect(plans[0]?.signal?.aborted).toBe(false);
		oldPlan.resolve();
		expect(calls("planStep")).toBe(1);
		expect(inputs).toEqual([]);
		const speechEnd = performance.now();
		await Bun.sleep(40);
		await say(words("final", 2, apple), words("final", 2, apple));
		await until(() => !element("review").hidden, "apple review");
		expect(element("intent").textContent).toBe(apple);
		activateFixture(process.pid);
		element("allow").click();
		element("allow").click();
		await until(
			() => element("caption").textContent === "The apple is selected.",
			"apple completed",
		);
		expect(inputs).toMatchObject([{ window: 30, x: 750 }]);
		expect(restored).toEqual([30, 30]);
		const elapsed = inputs[0]!.at - speechEnd;
		expect(elapsed).toBeGreaterThanOrEqual(0);
		expect(calls("approve")).toBe(1);

		// A window switch in the same process leaves the pixels unchanged. Only
		// the controller's target recheck can reject the reviewed input.
		await say(started(3));
		await Bun.sleep(40);
		await say(words("final", 3, afterApple));
		await until(() => !element("review").hidden, "plum review");
		expect(element("intent").textContent).toBe(afterApple);
		expect(plans.at(-1)?.steps.join("\n")).toContain(
			'{"task":"Choose the apple","result":"done: The apple is selected."}',
		);
		frontWindow = 31;
		activateFixture(process.pid);
		element("allow").click();
		await until(
			() =>
				element("caption").textContent?.startsWith("Target changed.") === true,
			"focus rejection",
		);
		expect(inputs).toHaveLength(1);
		expect(restored).toEqual([30, 30]);

		// Clicking Allow takes focus after a real switch to a different app.
		// Seeing Tedix in front is insufficient to restore the reviewed app.
		activateFixture(42);
		await say(started(4));
		await Bun.sleep(40);
		await say(words("final", 4, orange));
		await until(() => !element("review").hidden, "orange review");
		activateFixture(43);
		activateFixture(process.pid);
		element("allow").click();
		await until(
			() =>
				element("caption").textContent?.startsWith("Target changed.") === true,
			"app switch rejection",
		);
		expect(restored).toEqual([30, 30]);
		expect(inputs).toHaveLength(1);
		activateFixture(42);

		// A correction drops the pending plan but remembers the input already sent.
		await say(started(5));
		await Bun.sleep(40);
		await say(words("final", 5, fig));
		await until(() => !element("review").hidden, "fig review");
		activateFixture(process.pid);
		element("allow").click();
		await until(
			() => plans.filter(({ task }) => task === fig).length === 2,
			"fig second step",
		);
		expect(inputs).toHaveLength(2);
		expect(inputs[1]).toMatchObject({ text: "7+8=", window: 31 });
		const approved = calls("approve");
		await say(started(6), words("partial", 6, lime));
		await until(() => plans.at(-1)?.signal?.aborted === true, "fig cancelled");
		figNext.resolve();
		await Bun.sleep(40);
		await say(words("final", 6, lime));
		await until(
			() => !element("review").hidden && element("intent").textContent === lime,
			"lime review",
		);
		const corrected = plans.at(-1)!;
		expect(corrected.task).toBe(lime);
		expect(corrected.steps).toHaveLength(1);
		expect(corrected.steps[0]).toContain('"7+8="\nAction sent.');
		expect(corrected.steps[0]).not.toContain(apple);
		expect(inputs).toHaveLength(2);
		expect(calls("approve")).toBe(approved);
		element("allow").click();
		await until(
			() => element("caption").textContent === "The lime is selected.",
			"lime completed",
		);
		expect(inputs).toHaveLength(3);
		expect(inputs[2]).toMatchObject({ x: 300 });

		// Stop while the planner is returning a proposal.
		await say(started(7), words("final", 7, peach));
		await until(() => plans.some(({ task }) => task === peach), "peach plan");
		expect(plans.at(-1)?.steps).toEqual([]);
		const beforeStop = calls("planStep");
		const stop = shortcuts.get("Command+Shift+.");
		expect(stop).toBeDefined();
		stop?.();
		await until(
			() => plans.at(-1)?.signal?.aborted === true,
			"stop cancelled the plan",
		);
		await until(
			() => !shortcuts.has("Command+Shift+."),
			"stop shortcut released with the session",
		);
		await say(words("final", 7, peach));
		stoppedPlan.resolve();
		await Bun.sleep(0);
		expect(calls("planStep")).toBe(beforeStop);
		expect(microphone.stop).toHaveBeenCalledTimes(1);
		expect(inputs).toHaveLength(3);
		expect(
			log.mock.calls
				.flat()
				.filter((line) => line.startsWith("Control Mac ended:")),
		).toEqual(["Control Mac ended: stopped"]);
		console.log(
			`Control Mac replay: ${elapsed.toFixed(1)} ms from synthetic speech end to first input (40 ms final delay, immediate simulated review).`,
		);
	} finally {
		noLocalModel = false;
		if (watchIntent) lateLook.resolve();
		if (mode.startsWith("lesson") || mode.endsWith("Job")) {
			for (const job of jobHolds ?? []) job.resolve();
			agentJobs = agentStop = jobServer = jobHolds = undefined;
			agentAnswer = "Codex has the job.";
			handedJobs = undefined;
		}
		alert.resolve("none");
		screenAlert = undefined;
		if (inspectionFailure === "screenRecordingRefused")
			screenAccess = "granted";
		inspectionFailure = undefined;
		element("stop").click();
		if (!panel.webContents.isDestroyed()) panel.destroy();
		oldPlan.resolve();
		stoppedPlan.resolve();
		figNext.resolve();
		revisedPlan.resolve();
		clearInterval(tick);
		fixtureClipboard = "";
		mainEvents.removeAllListeners();
		rendererEvents.removeAllListeners();
		shortcuts.clear();
		appEvents.removeAllListeners();
		powerEvents.removeAllListeners();
		await browser.close();
		await rm(profile, { recursive: true, force: true });
		restoreVersion();
		restorePlatform();
		displays = [display];
		sharedWindowRect = "0,0,800,600";
		for (const [key, descriptor] of globals) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	}
}

for (const [name, mode] of [
	["opens native setup from the signed-out panel", "setupSignedOut"],
	[
		"opens native setup when the Cloud page didn't load",
		"setupCloudUnavailable",
	],
	["shows how to get a model when local setup is incomplete", "setupNoModel"],
	[
		"shows what to do when the saved local model is offline",
		"setupOfflineModel",
	],
	["keeps the configured local composer", "setupLocal"],
	["keeps the signed-in Cloud composer", "setupCloud"],
] as const)
	test(`Control Mac setup: ${name}`, () => replay(mode));

test("a plan's drawings show on its display, clear on a new picture or cancel, and stay for the final reply", () =>
	replay("lessonDrawn"));
test("a moved shared window retires its callout and Draw before teaching again", () =>
	replay("lessonWindowMoved"));

for (const acts of [undefined, "runs"] as const)
	for (const [name, mode] of [
		["lesson buttons return focus without sending input", "lessonInkFocus"],
		["no follow-up in a lesson becomes input", "lesson"],
		["words before a lesson's first reply are only shown", "lessonPending"],
		["a first reply without a step still makes a lesson", "lessonDeclared"],
		["a watched task waits for the lesson to end", "lessonWatch"],
		["no job is handed over during a lesson", "lessonJob"],
		["a late stop that failed is shown beside newer words", "lessonLateStop"],
		["an unanswered lesson does not hand off a job", "lessonUnansweredJob"],
		["an unanswered lesson does not arm a watch", "lessonUnansweredWatch"],
		[
			"a held job leaves later words to normal action consent",
			"lessonUnansweredJobAction",
		],
		[
			"a joint watch request with an ordinary reply uses normal action consent",
			"lessonUnansweredWatchAction",
		],
		["a prior watch waits for an unanswered lesson", "lessonPriorWatch"],
		[
			"Stop discards a watch waiting behind an unanswered lesson",
			"lessonPriorWatchStop",
		],
		[
			"watch and job controls work while a lesson is unanswered",
			"lessonControls",
		],
		["a lesson whose first plan failed is still shown", "lessonFailed"],
		["a lesson corrected during capture is still shown", "lessonCapture"],
		["a failed request can be corrected", "lessonCorrectedFailure"],
		["a request can be corrected during capture", "lessonCorrectedCapture"],
		["typed words replace a failed lesson", "lessonTyped"],
		["typed watch and job commands act as spoken ones", "lessonTypedControls"],
		["a typed command leaves the running task alone", "lessonTypedRunning"],
		[
			"typed commands keep a lesson, a new request ends it",
			"lessonTypedLesson",
		],
		["a typed job request in a lesson is only shown", "lessonTypedJob"],
		["a job asked after an unanswered request is held", "lessonHeldStart"],
		["a typed task holds a job asked before a reply", "lessonSessionHeld"],
		["a typed lesson takes no typed job request", "lessonSessionLesson"],
		["typed commands keep a typed task to its end", "lessonSessionTask"],
		["a typed watch session takes typed commands", "lessonSessionWatch"],
		["call-offs negated or unclear keep a delayed task", "lessonSessionKeep"],
		["a typed never mind ends a typed task's session", "lessonSessionOff"],
		["typed Stop and cancel call off a task and its card", "lessonOffTask"],
		["typed Stop and cancel call off a watch", "lessonOffWatch"],
		["typed Stop and cancel call off a lesson", "lessonOffLesson"],
		...(
			[
				"Replaced",
				"Asked",
				"Early",
				"Paused",
				"OtherJob",
				"Repeated",
				"Confirmed",
				"Ended",
				"Cancelled",
				"NextSession",
				"ScreenLost",
				"OnTime",
				"OnTimeTwo",
				"OnTimeConfirmed",
				"OnTimeWatch",
				"Unordered",
				"Arrived",
				"Retry",
				"RetryMixed",
				"RetryOvertaken",
				"RetryDismissed",
				"RetryAfterEnd",
				"RetryScreenLost",
				"DismissedBefore",
				"DismissedAfter",
				"DismissedNewer",
				"DismissedAgain",
				"DismissedStop",
				"DismissedSession",
			] as const
		).map(
			(name) => [`late stop: ${name}`, `lessonSessionStop${name}`] as const,
		),
		["two quick commands keep the running task", "lessonPairs"],
		["input while a command is pending holds the task", "lessonWaitingInput"],
		["an empty final leaves a pending command in charge", "lessonEmptyFinal"],
		[
			"an empty final keeps the answer with no task waiting",
			"lessonIdleCommand",
		],
		["a command keeps the step queued behind a plan", "lessonFollowOn"],
		["a command cannot revive a replaced pending plan", "lessonReplacement"],
		["a late or blocked reply leaves later words alone", "lessonBlocked"],
		["a disconnect drops what follows a failed lesson", "lessonGone"],
	] as const)
		test(
			`${name}, ${acts ? "without" : "with"} cards`,
			() => replay(mode, undefined, acts),
			40_000,
		);
for (const acts of [undefined, "runs"] as const)
	for (const name of ["One", "Two", "Older", "Newer", "Stays"] as const)
		test(
			`late stop: Dismiss at handoff ${name}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonSessionStopHandoff${name}`, undefined, acts),
			40_000,
		);
for (const acts of [undefined, "runs"] as const)
	for (const scenario of correctionScenarios)
		test(
			`correction box at first plan return: ${scenario}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonQueuedEditing${scenario}`, undefined, acts),
			40_000,
		);
for (const input of ["typed", "spoken"] as const)
	for (const sample of Object.keys(
		localCallOffCases,
	) as (keyof typeof localCallOffCases)[])
		test(`pending local call-off: ${input} ${sample}`, () =>
			replay(`lessonQueuedCallOff:${input}:${sample}`, undefined, "runs"));
for (const acts of [undefined, "runs"] as const)
	for (const how of ["Typed", "Spoken"] as const)
		test(
			`pending replacement and next step: ${how}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonQueuedReplacement${how}`, undefined, acts),
			40_000,
		);
for (const how of ["Typed", "Spoken"] as const)
	test(
		`pending correction result scope: ${how}`,
		() => replay(`lessonQueuedPendingScope${how}`, undefined, "runs"),
		40_000,
	);
for (const acts of [undefined, "runs"] as const)
	for (const kind of [
		"After",
		"Conditional",
		"Unpunctuated",
		"Additive",
		"AdditiveMarkersSpoken",
		"AdditiveMarkersTyped",
		"Clarification",
		"SpokenJobs",
		"TypedJobs",
		"JobEffects",
		"MutedJobs",
		"EndedSpokenJob",
		"EndedTypedJob",
	] as const)
		test(
			`queued tasks: ${kind}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonQueued${kind}`, undefined, acts),
			kind.startsWith("AdditiveMarkers") ? 180_000 : 40_000,
		);
for (const acts of [undefined, "runs"] as const)
	for (const scenario of [
		"ClosedBox",
		"OpenBox",
		"PendingSpeech",
		"LatePlan",
		"Plain",
	] as const)
		test(
			`first typed follow-up after Mute: ${scenario}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonQueuedAfterMute${scenario}`, undefined, acts),
			40_000,
		);
for (const acts of [undefined, "runs"] as const)
	for (const scenario of Object.keys(
		afterUnmute,
	) as (keyof typeof afterUnmute)[])
		test(
			`first turn after unmute: ${scenario}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonQueuedAfterMuteUnmuted${scenario}`, undefined, acts),
			40_000,
		);
for (const acts of [undefined, "runs"] as const)
	for (const [name, pair] of [
		["two slow typed commands keep a Run text task", "ordered"],
		["typed commands answered in reverse keep a Run text task", "reversed"],
		["a refused stop after a status keeps a Run text task", "refused"],
		["two commands over a card ask for it again", "card"],
		["a watch seen during two commands waits for the task", "watched"],
		["Stop ends a task with two commands out", "stop"],
		["new typed words replace a task with a command out", "replaced"],
		["a command after a replacement keeps only that", "replacedThenStop"],
	] as const)
		test(`${name}, ${acts ? "without" : "with"} cards`, () => {
			typedPair = pair;
			return replay("lessonSessionPairs", undefined, acts);
		}, 40_000);
test("a held job explains how to cancel in German", async () => {
	language = "de-DE";
	try {
		await replay("lessonHeldStart");
	} finally {
		language = "en-US";
	}
}, 20_000);
test(
	"screen instructions bypass the job, while ambiguity and a delayed stop send no screen input",
	() => replay("lessonScreenHandoff", undefined, "runs"),
	55_000,
);
for (const acts of ["runs", undefined] as const)
	test(
		`job status and stop with the pointer kept in place, ${acts ? "without" : "with"} cards`,
		() => replay("backgroundJob", undefined, acts),
		20000,
	);
for (const acts of ["runs", undefined] as const)
	test(
		`polite job status and stop with the pointer following, ${acts ? "without" : "with"} cards`,
		() => replay("foregroundJob", undefined, acts),
		20000,
	);
test(
	"delayed speech drives Control Mac without sending input to a stale target",
	() => replay("voice"),
	10000,
);
test("job marks reach neither the caption nor the live model, nor count in its limit", async () => {
	// An agent's own marks make ours 301 long.
	const own = "\u2063".repeat(300);
	const news = [
		`Codex may not have been stopped: ${own}\n${"x".repeat(100)}`,
		"Codex is done: second job\nSharing stopped.",
	];
	const joined = joinAnswers(news);
	try {
		for (const [tag, caption] of [
			["en-US", news.join("\n")],
			["de-DE", inGerman(joined)],
		] as const) {
			language = tag;
			agentJobs = [];
			agentAnswer = joined;
			jobsSeen = undefined;
			await replay("liveVoice");
			expect(jobsSeen as { caption: string; told: string } | undefined).toEqual(
				{
					caption,
					told: news.join("\n").slice(0, 450),
				},
			);
		}
	} finally {
		language = "en-US";
		agentJobs = undefined;
		agentAnswer = "Codex has the job.";
	}
}, 20000);
test(
	'a live "No." with nothing to cancel leaves the reply shown',
	() =>
		replay(
			"liveVoice",
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			"nothingPending",
		),
	20000,
);
for (const [name, late] of [
	["a late request, after never mind", { off: ["Never mind."] }],
	["a late request, after no with a new onset", { off: ["No."], onset: true }],
	[
		"a late request, after a split German call-off",
		{ off: ["Vergiss", "es."], onset: true, pause: 1800, after: 300 },
	],
	[
		"a late request, after words with no full stop",
		{ off: ["never mind"], after: 100 },
	],
	[
		"a request reported missing, then called off",
		{ off: ["Hold on."], pause: 5600 },
	],
	["two call-offs in a row", { off: ["No.", "Never mind."], pause: 1900 }],
	["words that may call it off", { off: ["Scratch that."], unsure: true }],
	["withdrawing with a German verb", { off: ["Streich das."], unsure: true }],
	["adding a summary", { off: ["Summarize that."], onset: true, keep: true }],
	["adding an explanation", { off: ["Explain that."], keep: true }],
	[
		"adding a translation",
		{ off: ["Übersetze", "das."], onset: true, during: true, keep: true },
	],
	["adding a previously unseen verb", { off: ["Proofread it."], keep: true }],
	[
		"German words that may call it off, with a new onset",
		{ off: ["Doch", "nicht."], onset: true, unsure: true },
	],
	[
		"a split retraction with a new onset",
		{
			off: ["Take", "that back."],
			onset: true,
			unsure: true,
			after: 0,
			during: true,
		},
	],
	[
		"an unseen judgment after the original sentence",
		{ off: ["That was incorrect."], unsure: true },
	],
	[
		"assent and quoted words continue",
		{ off: ["Yes, thanks. Type “take that back”."], onset: true, keep: true },
	],
	["the next request after an idle no", { off: ["No."], idle: true }],
	[
		"the next request after an idle no with a new onset",
		{ off: ["Never mind."], idle: true, onset: true },
	],
] as const)
	for (const acts of [undefined, "runs"] as const)
		test(
			`live call-off: ${name}${acts ? " with no card" : ""}`,
			() =>
				replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
					late: { ...late, off: [...late.off] },
				}),
			30000,
		);
for (const acts of [undefined, "runs"] as const) {
	for (const off of [
		["Disregard the previous", "request."],
		["Das brauche ich nicht mehr."],
	]) {
		test(
			`live retraction before handoff: ${off.join(" ")} (${acts ?? "card"})`,
			() =>
				replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
					late: { off, unsure: true, during: true },
				}),
			30000,
		);
	}
	for (const off of [
		["Warte, doch nicht."],
		["Ignore my earlier instruction."],
	] as const) {
		test(
			`live retraction after handoff: ${off[0]} (${acts ?? "card"})`,
			() =>
				replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
					afterHandoff: off,
					onset: false,
				}),
			8000,
		);
	}
	for (const off of [
		["Don't let it go."],
		["Don't scratch that."],
		["Das nehme ich nicht zurück."],
	]) {
		test(
			`live continuation keeps its effect: ${off[0]} (${acts ?? "card"})`,
			() =>
				replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
					late: { off, keep: true, onset: true },
				}),
			10000,
		);
	}
}
test("late live transcript fragments don't interrupt a plan, but fresh speech does", () =>
	replay("liveVoice"));
for (const [sample, acts] of [
	["splitSoundWithOnset"],
	["splitSoundWithStop"],
	["splitSoundSlow"],
	["splitSoundSlow", "runs"],
] as const)
	test(`live ${sample} preserves the pending step and the next spoken request (${acts ?? "card"})`, () =>
		replay(
			"liveVoice",
			undefined,
			acts,
			undefined,
			undefined,
			undefined,
			sample,
		));
for (const [unclosed, onset, acts] of [
	[["[noise no wait, the plum instead"], false, undefined],
	[["(cough choose the apple"], true, "runs"],
	[["[wind", " Choose the apple"], false, "runs"],
	// However long the note grows, split or in one piece.
	[
		[
			"[door",
			" no",
			" wait,",
			" I",
			" want",
			" the",
			" plum",
			" instead",
			" of that",
		],
		false,
		undefined,
	],
	[
		["(door", " no wait, the plum instead", " no wait, the plum instead"],
		false,
		"runs",
	],
	[
		["[the neighbour's terrier yapping at the van no wait, the plum instead"],
		false,
		undefined,
	],
	[
		["*the neighbour's terrier yapping at the van no wait, the plum instead"],
		true,
		"runs",
	],
	[
		["[the neighbour's terrier yapping at the van, please Stop."],
		false,
		"runs",
	],
	// Another bracket does not end the first one.
	[["[door no wait, the plum", " ("], false, undefined],
] as const)
	test(
		`live words in a note never closed stop the older step (${unclosed.join("|")}, ${acts ?? "card"})`,
		() =>
			replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
				unclosed: [...unclosed],
				onset,
			}),
		20000,
	);
for (const [at, acts, note] of [
	[1000, "runs"],
	[1770, "runs"],
	[1000, undefined],
	[1770, undefined],
	[1830, undefined],
	[1000, undefined, "closed"],
	[947, "runs", "no-stop"],
	[947, undefined, "no-stop"],
	[1543, "runs", "pointer"],
] as const)
	test(
		`live fresh speech at ${at} ms replaces the old request (${acts ?? "card"}, ${note ?? "open note"})`,
		() =>
			replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
				doubt: "freshSpeech",
				at,
				note,
			}),
		9000,
	);
for (const [doubt, at] of [
	["move", 2200],
	["click", 2200],
	["move", 1000],
	["click", 1400],
	["crossing", 1730],
	["delegation", 2200],
	["delegation", 840],
	["review", 1000],
] as const)
	test(
		`live Stop in doubt clears ${doubt} at ${at} ms and accepts a fresh request`,
		() =>
			replay(
				"liveVoice",
				undefined,
				doubt === "review" ? undefined : "runs",
				undefined,
				undefined,
				undefined,
				{ doubt, at },
			),
		9000,
	);
for (const [name, when] of [
	["600 ms before handoff, with fresh speech", "handoff600"],
	["1100 ms before handoff, with fresh speech and punctuation", "handoff1100"],
	["600 ms before handoff, with no new utterance", "ambiguous600"],
	[
		"1100 ms before handoff, with punctuation but no new utterance",
		"ambiguous1100",
	],
	["split across a second handoff", "splitHandoff"],
	["while Allow can still be pressed", "pendingAllow"],
	["while an automatic planner response is pending", "pendingAutomatic"],
] as const)
	test(`live Stop ${name}`, () =>
		replay(
			"liveVoice",
			undefined,
			when === "pendingAutomatic" ? "runs" : undefined,
			undefined,
			undefined,
			undefined,
			when,
		));
for (const [name, when] of [
	["while a card waits", "callOffCard"],
	["while the first plan is still out", "callOffPlanning"],
] as const)
	test(
		`live call-off without a request ${name}`,
		() =>
			replay(
				"liveVoice",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				when,
			),
		30000,
	);
for (const afterHandoff of [
	["Scratch", " that."],
	["Bin that."],
	["Doch nicht."],
	["Wrong."],
	["Kommando zurück."],
	["Stopp,", " doch nicht."],
	["Halt,", " doch nicht."],
	["Ah, scrap all of it."],
	["Besser doch nicht."],
] as const) {
	for (const onset of [false, true]) {
		for (const acts of [undefined, "runs"] as const) {
			test(
				`live call-off after handoff: ${afterHandoff.join("")} (${onset ? "onset" : "no onset"}, ${acts ?? "card"})`,
				() =>
					replay(
						"liveVoice",
						undefined,
						acts,
						undefined,
						undefined,
						undefined,
						{
							afterHandoff,
							onset,
						},
					),
				8000,
			);
		}
	}
}
for (const [first, ...rest] of [
	["Summarize", " that."],
	["Entzerre das."],
] as const)
	for (const acts of [undefined, "runs"] as const)
		test(
			`live pronoun addition after handoff: ${[first, ...rest].join("")} (${acts ?? "card"})`,
			() =>
				replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
					afterHandoff: [first, ...rest],
					onset: true,
					outcome: "addition",
				}),
			12000,
		);
test("live call-off after handoff beats Allow on a visible card", () =>
	replay("liveVoice", undefined, undefined, undefined, undefined, undefined, {
		afterHandoff: ["Halt,", " doch nicht."],
		onset: false,
		plan: "card-open",
	}));
test("live call-off after handoff also drops a plan arriving after cancellation", () =>
	replay("liveVoice", undefined, "runs", undefined, undefined, undefined, {
		afterHandoff: ["No, chuck it all."],
		onset: true,
		plan: "late",
	}));
for (const [words, outcome] of [
	["Don't stop.", "continue"],
	["Nicht abbrechen.", "continue"],
	["Stopp doch nicht.", "continue"],
	["Please do not stop.", "continue"],
	["Please stop.", "stop"],
] as const)
	for (const acts of [undefined, "runs"] as const)
		test(
			`delegated Stop contrast: ${words} (${acts ?? "card"})`,
			() =>
				replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
					afterHandoff: [words],
					onset: true,
					plan: acts ? undefined : "card-open",
					outcome,
				}),
			8000,
		);
for (const [name, when] of [
	["before the utterance ends", "beforeEnd"],
	["after the utterance ends", "afterEnd"],
	["said as a polite question", "politeQuestion"],
	["with a dash before please", "dashPlease"],
	["with no local onset, unlike quoted, unrelated or longer words", "noOnset"],
	["600 ms after delegation, with a live reply", 600],
	["1100 ms after delegation, without a live reply", 1100],
	[
		"2 s after delegation, with continuing sound and a delayed handoff",
		"sound",
	],
	["when muted before the quiet timer fires", "mute"],
	["when live voice goes idle before the quiet timer fires", "idle"],
] as const)
	test(
		`a live "Stop" with no request ends Control Mac ${name}`,
		() =>
			replay(
				"liveVoice",
				undefined,
				undefined,
				undefined,
				undefined,
				undefined,
				when,
			),
		40000,
	);
for (const [name, pauses, acts, then] of [
	["with no takeover", [], "runs"],
	["after an automatic resume", ["move"], "runs"],
	["after Continue", ["click"], "runs"],
	["after repeated takeovers", ["move", "click", "move"], "runs"],
	["that a takeover ends", ["move"], undefined],
	[
		"replaced during a pause, for the newer one only",
		["click"],
		"runs",
		"newer",
	],
	["stopped during a pause with none", ["click"], "runs", "stop"],
	["replaced by speech after a click", ["click"], "runs", "spoken"],
	["replaced by speech during a move", ["move"], "runs", "spoken"],
	[
		"replaced by speech after a takeover with cards",
		["move"],
		undefined,
		"spoken",
	],
	[
		"replaced by speech after an automatic resume",
		["move"],
		"runs",
		"spokenAfter",
	],
	["replaced by speech after Continue", ["click"], "runs", "spokenAfter"],
	[
		"told to Stop aloud during a pause, with none",
		["click"],
		"runs",
		"saidStop",
	],
	["muted during a pause, with none", ["click"], "runs", "muted"],
	[
		"paused by a click and then told to stop watching",
		["click"],
		"runs",
		"command",
	],
	[
		"paused by a click and then typed a command",
		["click"],
		"runs",
		"typedCommand",
	],
] as const)
	test(
		`a live delegation is answered once ${name}`,
		() =>
			replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
				pauses: [...pauses],
				then,
			}),
		15000,
	);
for (const [name, watch, acts] of [
	["noise, watch alone", { sound: ["[wind", " pitter patter"] }],
	["noise, watch alone", { sound: ["[wind", " pitter patter"] }, "runs"],
	[
		"noise, pending task",
		{ sound: ["[wind", " pitter patter"], pending: true },
	],
	[
		"noise, pending task",
		{ sound: ["[wind", " pitter patter"], pending: true },
		"runs",
	],
	[
		"other noise, pending task",
		{ sound: ["(kettle", " hissing softly"], pending: true },
		"runs",
	],
	["correction", { sound: ["[wind", " no wait, leave the pear"] }],
	["stop watching", { sound: ["[wind", " stop watching"], pending: true }],
	// Words in a note never closed are held without a second onset too.
	["note with no new onset", { sound: ["[wind", " pitter"], oneOnset: true }],
	[
		"long call-off",
		{
			sound: [
				"[the neighbour's terrier yapping at the van",
				" don't watch for it anymore",
			],
		},
		"runs",
	],
] as const)
	test(
		`a held ${name} says the watch ended (${acts ?? "card"})`,
		() =>
			replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
				watch: { ...watch, sound: [...watch.sound], ends: true },
			}),
		20000,
	);
for (const [name, watch, acts] of [
	["closed note", { sound: ["[wind", " pitter patter]"] }, "runs"],
	["silence", {}],
	[
		"request held in doubt",
		{ sound: ["Choose the pear.", " Scratch that."] },
		"runs",
	],
] as const)
	test(
		`a live watch still fires after a ${name} (${acts ?? "card"})`,
		() =>
			replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
				watch: "sound" in watch ? { ...watch, sound: [...watch.sound] } : watch,
			}),
		20000,
	);
test("a fresh ordinary live follow-up keeps the pending task", () =>
	replay(
		"liveVoice",
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		"followUp",
	));
test("a typed correction keeps completed steps and drops the action awaiting review", () =>
	replay("typedCorrection"));
test(
	"Nightly opens and scrolls on partial speech, cancels a revision, and holds typing for the final sentence",
	() => replay("voiceDraft", undefined, "runs"),
	10000,
);
test("an unanswered typed task explains the timeout and cannot send the action", () =>
	replay("timeout"));
test("Local Build and Nightly open a named app and save without a review", () =>
	replay("directLaunch", undefined, "runs"));
for (const [name, task, step, sent] of [
	[
		"opens the app the request names",
		"Open Sketch Pad, but do not change anything.",
		["open_app", "Sketch Pad"],
		["Sketch Pad"],
	],
	[
		"does not open an app the request does not plainly name",
		"Open Sketch, but do not change anything.",
		["open_app", "Sketch Pad"],
		[],
	],
	["does not click", "Choose the apple", ["click", ""], []],
] as const)
	test(`with no window in front a typed request ${name}`, () => {
		desktopCase = { task, step: [...step], sent: [...sent] };
		return replay("desktop", undefined, "runs");
	});
test("Nightly pastes two values with one separator and no trailing space after a keyboard handoff", () =>
	replay("crossAppCopy", undefined, "runs"));
test("a shown step's overlay takes no mouse once Draw is off or the step ends", () =>
	replay("overlayMouse"));
test("a plan made while the screen alert was up is dropped and nothing is sent until it is gone", () =>
	replay("screenAlert"));
test("without a screen alert the first action goes out once the watch has answered", () =>
	replay("noScreenAlert"));
test.each([
	["a screen alert that appears after the startup watch", "lateScreenAlert"],
	["refused Screen Recording", "screenRecordingRefused"],
	["a changed target with no screen alert", "changedTarget"],
] as const)(
	"failed inspection explains %s without sending input",
	(_name, mode) => replay(mode),
);
test("a typed task without Screen Recording does not start and keeps its text", async () => {
	screenAccess = "not-determined";
	try {
		await replay("noScreenRecording");
	} finally {
		screenAccess = "granted";
	}
});
test("capture that failed during the alert is retried after dismissal", () =>
	replay("captureRetry"));
test("Return sends a typed task once and Stop cancels its open approval", () =>
	replay("stop"));

test("in German a finished, a stopped and a refused task show German only", async () => {
	language = "de-DE";
	try {
		for (const mode of ["coveredClick", "stop"] as const) {
			seen.length = 0;
			await replay(mode);
			// The request and the model's answer stay as they were written.
			const ours = seen
				.join("\n")
				.replaceAll("Choose the apple", "")
				.replaceAll("The apple is selected.", "")
				.replaceAll("Control Mac", "");
			expect(ours).toContain(
				mode === "stop" ? "Du hast Stopp gedrückt." : "Abgebrochen. Du hast",
			);
			expect(ours).toContain(
				"Was Control Mac getan hat".replace("Control Mac", ""),
			);
			expect(
				ours.match(
					/^.*\b(the|you|to|and|is|it|of|Run|Ask|Click(ed)?|Cancel(led)?|Press|Allow|Review|Settings|Sharing|Screen|Listening|Microphone|Stop|Stopped|Time|Result|Task|Done|Edit|Clear|Recent|Open|Next|Draw)\b.*$/gm,
				),
			).toBeNull();
		}
	} finally {
		language = "en-US";
	}
}, 20000);
test("Stop with no task running returns to the app the person came from", () =>
	replay("idleStop"));
for (const locale of ["en-US", "de-DE"] as const)
	for (const state of [
		"Running",
		"Finished",
		"Unconfirmed",
		"Stopped",
	] as const)
		test(`session Stop receipt: ${state} job (${locale})`, async () => {
			language = locale;
			try {
				await replay(`lessonStopReceipt${state}`);
			} finally {
				language = "en-US";
			}
		}, 15000);
test("the shortcut opens a capsule ready to type and hands the keyboard back to act", () =>
	replay("shortcut", undefined, "runs"));

test("Tedix still in front can retry the typed draft by choosing a window", () =>
	replay("noTarget"));
test("obscured selected window stops before review", () => replay("obscured"));
test("a typed question reads the selected window while a sibling has focus", () =>
	replay("readQuestion"));
test("a typed watch reads the selected window while a sibling has focus", () =>
	replay("readWatch"));
for (const [words, result, until, decoy] of [
	[
		"Once the spinner is gone, can you click the pear?",
		{ task: "can you click the pear?" },
		"the spinner is gone",
	],
	[
		"When ‘Don’t worry, we saved it’ appears, click the pear.",
		{ task: "click the pear" },
		"‘Don’t worry, we saved it’ appears",
		"‘Don’t worry",
	],
	[
		"When 'Don't worry, we saved it' appears, click the pear.",
		{ task: "click the pear" },
		"'Don't worry, we saved it' appears",
		"'Don't worry",
	],
	[
		"Wenn «L’écran charge, patientez» verschwindet, kannst du auf die Birne klicken?",
		{ task: "kannst du auf die Birne klicken?" },
		"«L’écran charge, patientez» verschwindet",
	],
	["When the upload finishes click the pear", "clarify"],
	["When the spinner is gone, can you see the pear?", "question"],
	["When the spinner is gone, can you tell me?", "tell"],
	["When the spinner is gone, could you click the pear?", "cancel"],
	[
		"When “Are you sure, really?” is visible, click the pear, please",
		{ task: "click the pear, please" },
	],
	[
		"Wenn did not finish zu sehen ist, klicke auf die Birne",
		{ task: "klicke auf die Birne" },
	],
	["When Are you sure is on screen, click the pear.", "clarify"],
	["When Was this helpful shows, click the pear.", "clarify"],
	["When is ready turns true, click the pear.", "clarify"],
	["When Did Not Finish becomes visible, click the pear.", "clarify"],
	["Tell me when Should I stay shows.", "clarify"],
	["When Could Be Better can be seen, click the pear.", "clarify"],
	["When Is The Meeting, do you know?", "question"],
	["Tell me when Is The Meeting, please.", "clarify"],
	["When are tonight's shows, do you know?", "question"],
	["When are all shows, do you know?", "question"],
	["When might the ferry leave, do you know?", "question"],
	["When exactly is the dentist, do you know?", "question"],
	["When is the day the plumber shows up, do you know?", "question"],
	["Tell me when might the ferry leave.", "clarify"],
	["When couldn't the warning have appeared, can anyone answer?", "question"],
	["Wenn ist das Meeting, weisst du das?", "question"],
	["Sag mir Bescheid, wenn das Meeting ist.", "tell"],
	["Gib mir Bescheid, wenn die Pause ist, bitte.", "tell"],
	["Tell me when “Are you sure” is visible", "tell"],
	["Stop once are we done vanishes", "stop"],
	["When “Does not compute” is gone, click the pear", "cancel"],
	["Once Should I stay loads, click the pear.", { task: "click the pear" }],
	[
		"As soon as is ready turns true, click the pear.",
		{ task: "click the pear" },
	],
	["When the invisible timer expires, click the pear.", "cannot"],
	["When did the download finish, can you tell me?", "question"],
	["When will the parcel arrive, could you let me know please", "question"],
	// The fourth value is the part that an early cut would wait for.
	[
		"When the dialog, the blue one, appears, click the pear.",
		{ task: "click the pear" },
		"the dialog, the blue one, appears",
		"the dialog",
	],
	[
		"When the download finishes, or fails, click the pear.",
		{ task: "click the pear" },
		"the download finishes, or fails",
		"the download finishes",
	],
	[
		"Once the blue dialog, “Saved, thanks”, is visible, then click the pear, then press Enter.",
		{ task: "click the pear, then press Enter" },
		"the blue dialog, “Saved, thanks”, is visible",
		"the blue dialog",
	],
	["When the list shows milk, bread and eggs, click the pear.", "clarify"],
	["When the download finishes, or fails click the pear.", "clarify"],
	[
		"When the dialog, the blue one, appears, could you click the pear?",
		"cancel",
		"the dialog, the blue one, appears",
	],
] as const)
	for (const source of ["typed", "spoken"] as const)
		for (const acts of [undefined, "runs"] as const)
			test(
				`watch intent: ${words} (${source}, ${acts ? "automatic" : "cards"})`,
				() => replay({ words, source, result, until, decoy }, undefined, acts),
				12_000,
			);
test("an action proposed while reading an obscured window cannot reach action planning", () =>
	replay("questionAction"));
test("unresolved activation still requires the post-plan target check", () =>
	replay("ambiguous"));
test("Stop aborts pending activation and ignores a late refusal", () =>
	replay("stopActivation"));

test("the selected window can recover focus from Tedix before planning and after Allow once", () =>
	replay("panel"));
test("an approved task asks only for its risky step, also when that step is planned again", () =>
	replay("keptApproval"));
test("a 1024×768 click moves the toolbar and keeps its approval card off the target", () =>
	replay("coveredClick"));
test("a 1024×768 click moves the toolbar in Nightly without an approval card", () =>
	replay("coveredClick", undefined, "runs"));
for (const [build, acts] of [
	["Stable", undefined],
	["Nightly and Local Build", "runs"],
] as const)
	for (const [name, agent] of [
		["asks once per task, then before Return", { answer: "allow" }],
		[
			"with the window allowed still asks before Return",
			{ answer: "allow", window: true },
		],
		["sends no Return the person refused", { answer: "deny" }],
		["sends no Return whose card expired", { answer: "expire" }],
		["sends no Return after Stop", { answer: "stop" }],
	] as const)
		test(`a program's request in ${build} ${name}`, () =>
			replay("keptApproval", undefined, acts, undefined, undefined, agent));
for (const [name, role, answer] of [
	["sends a button's Space once when allowed", "AXButton", "allow"],
	["sends no Space the person refused", "AXButton", "deny"],
	["sends no Space after Stop", "AXButton", "stop"],
	["asks nothing for a Space in a text field", "AXTextField", "allow"],
] as const)
	test(`a program's request ${name}`, () =>
		replay("keptApproval", undefined, "runs", undefined, undefined, {
			answer,
			space: { role, label: role === "AXButton" ? "Senden" : "" },
		}));
test("the first typed word counts in a full-display frame presented during dispatch", () =>
	replay("wordEffect"));
test("opting in runs the requested edit in the original window without a card", () =>
	replay("wordEffect", undefined, undefined, undefined, "editor"));
test("opting in still asks before typing in Terminal", () =>
	replay("wordEffect", undefined, undefined, undefined, "terminal"));

for (const step of ["type", "press", "click"] as const) {
	for (const change of ["same", "focus", "content"] as const)
		test(`delayed ${step} proposal with ${change} fixture`, () =>
			replay("panel", { step, change }));
}
test("delayed typing ignores low amplitude image noise", () =>
	replay("panel", { step: "type", change: "noise" }));
test("delayed typing cannot return after Stop", () =>
	replay("panel", { step: "type", change: "stop" }));

for (const change of ["noFocus", "noFrame", "stopFrame"] as const)
	test(`delayed typing fails closed on ${change}`, () =>
		replay("panel", { step: "type", change }));

// Apps without accessibility support have no focus to compare. The picture
// check still runs, so they must not be refused outright.
test("delayed typing is reviewed when the app never reports a focus", () =>
	replay("panel", { step: "type", change: "neverFocus" }));

// Nightly asks nothing. The suite runs as Stable, so the value is passed in.
test("without cards a risky step is logged and goes on", () =>
	replay("panel", undefined, "runs"));
test("without cards a protected control still ends the task", () =>
	replay("panel", undefined, "refused"));
test("without cards Stop still prevents the step", () =>
	replay("panel", { step: "type", change: "stop" }, "runs"));
for (const [name, noteCase] of [
	["four note edits in the no-card window", undefined],
	[
		"four note edits in the no-card window with unverified typing",
		"unverified",
	],
	["pointer movement during dispatch shows the takeover pause", "takeover"],
	[
		"Continue after a takeover during dispatch reports the step that went out",
		"takeoverContinue",
	],
	[
		"a second window in the same app is reported after a dispatch timeout",
		"windowChanged",
	],
] as const)
	test(name, async () => {
		try {
			await replay("note", undefined, "runs", noteCase);
		} finally {
			noteInput = undefined;
		}
	});
for (const change of ["move", "takeover", "changedTarget"] as const)
	test(`Nightly replans after ${change} only when permitted`, () =>
		replay("panel", { step: "click", change }, "runs"));
test("a long takeover ends the task without input", () =>
	replay("panel", { step: "click", change: "pauseTimeout" }, "runs"));

async function twoWindows(run: TwoWindows) {
	two = run;
	try {
		return (await replay(
			"twoWindows",
			undefined,
			run.cards ? undefined : "runs",
		))!;
	} finally {
		two = undefined;
		noteInput = undefined;
	}
}
const transfer =
	"Copy the name and city from Safari into the open TextEdit note.";
const firstValue: Turn[] = [
	{ app: "Safari", action: "press", text: "cmd+c" },
	{ app: "Safari", action: "open_app", text: "TextEdit" },
	{ app: "TextEdit", action: "press", text: "cmd+v" },
];

test("two windows: both values are copied back and forth, also when a switch is confirmed late", async () => {
	const plan: Turn[] = [
		...firstValue,
		{ app: "TextEdit", action: "open_app", text: "Safari" },
		{ app: "Safari", action: "press", text: "cmd+c" },
		{ app: "Safari", action: "open_app", text: "TextEdit" },
		{ app: "TextEdit", action: "press", text: "cmd+v" },
		{ app: "TextEdit", action: "done", text: "Both values are in the note." },
	];
	const run = await twoWindows({
		task: transfer,
		plan,
		switches: ["ok", "late", "ok"],
	});
	expect(run.pasted).toEqual(["Ada", "Paris"]);
	expect(run.pictured.slice(0, plan.length)).toEqual(
		plan.map(({ app }) => app),
	);
	expect(run.status).toContain("Both values are in the note.");
});

// A constraint in another sentence takes nothing back; a refused app stays shut.
for (const [task, opens] of [
	[
		"Read the reference phrase on the Safari Dispatch slip. Put just that phrase into the empty Check.txt document already open in TextEdit. Do not save or close anything.",
		true,
	],
	[
		"Copy the reference phrase from Safari to TextEdit. Paste only the phrase into Check.txt. Do not save or close anything.",
		true,
	],
	[
		"Copy the reference phrase from Safari. Don’t paste it into TextEdit.",
		false,
	],
] as const)
	test(`two windows: a copy that ${opens ? "names its destination opens" : "refuses its destination does not open"} TextEdit: ${task}`, async () => {
		const run = await twoWindows({
			task,
			plan: opens
				? [
						...firstValue,
						{ app: "TextEdit", action: "done", text: "The phrase is there." },
					]
				: firstValue,
			switches: ["ok"],
		});
		expect(run.sent).toEqual(
			opens ? ["cmd+c", "TextEdit", "cmd+v"] : ["cmd+c"],
		);
		expect(run.pasted).toEqual(opens ? ["Ada"] : []);
		expect(run.status).toContain(
			opens ? "The phrase is there." : "I only open an app your request names.",
		);
	});

for (const [how, back] of [
	["by name", { action: "open_app", text: "Safari" }],
	// A part of Safari that TextEdit does not cover.
	["by a click on it", { action: "click", x: 100 }],
] as const)
	test(`two windows: a switch back ${how} that is refused stops after two tries`, async () => {
		const again: Turn = { app: "TextEdit", ...back };
		const run = await twoWindows({
			task: transfer,
			plan: [...firstValue, again, again, again],
			switches: ["ok", "refused", "refused", "refused"],
		});
		expect(run.sent.slice(3)).toHaveLength(2);
		expect(run.pictured).toHaveLength(5);
		expect(run.status).toContain(
			"I could not bring that window to the front. Bring it forward and ask again.",
		);
		// A switch that did not happen is not listed as a step that did.
		expect(run.steps.join("\n")).not.toMatch(/Brought Safari|Opened Safari/);
	});

for (const sheet of [false, true])
	test(`two windows: after the save the task ${sheet ? "looks again when a sheet asks where to save" : "ends without looking again"}`, async () => {
		windowTexts = ["Ada, Paris"];
		const run = await twoWindows({
			task: "Write Ada, Paris from Safari into the open TextEdit note and save it.",
			plan: [
				{ app: "Safari", action: "open_app", text: "TextEdit" },
				{
					app: "TextEdit",
					action: "type",
					text: "Ada, Paris",
					then: [
						{
							action: "press",
							text: "cmd+s",
							routineEdit: true,
							completes: true,
						},
					],
				},
				{
					app: "TextEdit",
					action: "done",
					text: "A sheet asks where to save.",
				},
			],
			switches: ["ok"],
			sheet,
		});
		expect(run.sent).toEqual(["TextEdit", "Ada, Paris", "cmd+s"]);
		if (sheet) expect(run.pictured.length).toBeGreaterThan(2);
		else expect(run.pictured).toHaveLength(2);
		expect(run.status).toContain(
			sheet
				? "A sheet asks where to save."
				: "Typed the text and pressed Save.",
		);
		windowTexts = [];
	});

// A part of TextEdit that Safari, in front, does not cover.
const onTextEdit: Turn = { app: "Safari", action: "click", x: 800 };
const inNote: Turn = {
	app: "TextEdit",
	action: "done",
	text: "The note is in front.",
};
test("two windows: the first click on a visible window of an app the request names brings it forward", async () => {
	const run = await twoWindows({
		task: "Click into the open TextEdit note.",
		plan: [onTextEdit, inNote],
		switches: ["ok"],
	});
	expect(run.sent).toEqual(["raise"]);
	expect(run.pictured).toEqual(["Safari", "TextEdit"]);
	expect(run.status).toContain("The note is in front.");
});
test("two windows: a click on a window of an app the request does not name is planned again, and ends the second time", async () => {
	const task = "Click into the open note.";
	const here: Turn = {
		app: "Safari",
		action: "done",
		text: "Stayed in Safari.",
	};
	const run = await twoWindows({
		task,
		plan: [onTextEdit, here],
		switches: [],
	});
	expect(run.sent).toEqual([]);
	// The new plan and the check of its completion, all in Safari.
	expect(new Set(run.pictured)).toEqual(new Set(["Safari"]));
	expect(run.pictured.length).toBeGreaterThan(1);
	expect(run.status).toContain("Stayed in Safari.");
	const ended = await twoWindows({
		task,
		plan: [onTextEdit, onTextEdit],
		switches: [],
	});
	expect(ended.sent).toEqual([]);
	expect(ended.status).toContain(
		"That window belongs to an app this task has not used.",
	);
});

test("two windows: a menu click and switching back and forth with nothing entered ends the task", async () => {
	// The click sends input each round, so the count of bare switches starts over.
	const round: Turn[] = [
		{ app: "Safari", action: "click", x: 100 },
		{ app: "Safari", action: "open_app", text: "TextEdit" },
		{ app: "TextEdit", action: "open_app", text: "Safari" },
	];
	const run = await twoWindows({
		task: transfer,
		plan: [...round, ...round, round[0]!],
		switches: Array(8).fill("ok"),
	});
	expect(run.sent).toHaveLength(6);
	expect(run.status).toContain("I keep going round the same steps");
});

test("two windows: text is noted before a click covers the window that shows it", async () => {
	const source: string[] = [];
	const hints: string[] = [];
	// A planner that reads both words in front and goes straight for the other
	// window. It can later type only what its own context still holds.
	cloudPlan = async ({ frame, timeline }) => {
		const context = (timeline?.entries ?? [])
			.map((entry) => entry.text ?? "")
			.join("\n");
		const app = decode(Buffer.from(frame.split(",")[1]!, "base64"), {
			useTArray: true,
		}).data[0]!;
		// The picture with TextEdit in front is the darker one.
		source.push(app < 128 ? "TextEdit" : "Safari");
		const step = (action: string, text = "", x = 0) => ({
			step: { action, text, x, y: x && 24, x2: 0, y2: 0, routineEdit: true },
			then: Promise.resolve([] as unknown[]),
		});
		const click = step("click", "", 51);
		const noted = /Noted from the screen[^:]*: (.*)/.exec(context)?.[1];
		if (source.at(-1) === "Safari") {
			if (noted) return click;
			if (!context.includes("can cover what it shows")) return click;
			hints.push(context);
			return {
				...step("wait", "note: River Stone"),
				then: Promise.resolve([click.step]),
			};
		}
		return context.includes("Text inserted")
			? step("done", "Appended the words.")
			: noted
				? step("type", " " + noted)
				: step("open_app", "Safari");
	};
	windowTexts = ["River Stone"];
	try {
		const run = await twoWindows({
			task: "Read the two words in Safari and append them after a space in the open TextEdit note.",
			plan: [],
			switches: ["ok"],
		});
		expect(run.sent).toEqual(["raise", " River Stone"]);
		expect(hints).toHaveLength(1);
		expect(source.slice(0, 3)).toEqual(["Safari", "Safari", "TextEdit"]);
	} finally {
		windowTexts = [];
		cloudPlan = undefined;
	}
});

test("two windows: a dropped connection before an action is planned once more and nothing is sent twice", async () => {
	const step = (action: string, text: string, x = 0) => ({
		step: { action, text, x, y: x && 24, x2: 0, y2: 0, routineEdit: true },
		then: Promise.resolve([] as unknown[]),
	});
	const open = {
		task: "Open the folder immediately to the right of Marble.",
		plan: [],
		switches: [],
		navigates: true,
	};
	let calls = 0;
	// Lost before the first action, and again after that action was sent.
	cloudPlan = async ({ timeline }) => {
		// The completion check asked beside the last plan is lost with it.
		if (!timeline?.checking) calls++;
		if (timeline?.checking || calls !== 2) throw new OsStreamInterrupted();
		return step("double_click", "Orchid", 51);
	};
	try {
		const run = await twoWindows(open);
		expect(run.sent).toEqual(["Orchid"]);
		expect(calls).toBe(3);
		expect(run.status).toContain(connectionLost);
	} finally {
		cloudPlan = undefined;
	}
});

test(
	"a declared show-me task sends no input, also once the declaration is gone",
	{ timeout: 20_000 },
	async () => {
		// A click the Mac would otherwise send without a card.
		const click = (showOnly: boolean) => ({
			step: {
				showOnly,
				action: "double_click",
				text: "Double-click Orchid",
				x: 51,
				y: 24,
				x2: 0,
				y2: 0,
				routineEdit: true,
			},
			then: Promise.resolve([
				{ action: "press", text: "cmd+s", routineEdit: true },
			] as unknown[]),
		});
		const asked: ScreenContext[] = [];
		cloudPlan = async (context) => {
			// The question is read off the picture first, which leaves it to be shown.
			if (!context.teach && !context.declaresShow)
				return {
					step: { action: "blocked", text: "To be pointed at" },
					then: Promise.resolve([]),
				};
			asked.push(context);
			if (asked.length === 1) return click(true);
			// Later replies declare nothing: the task stays the person's to do.
			if (asked.length === 2) return click(false);
			return {
				step: { action: "done", text: "Orchid is open" },
				then: Promise.resolve([]),
			};
		};
		try {
			const run = await twoWindows({
				task: "Wie öffne ich den Ordner Orchid?",
				plan: [],
				switches: [],
				shows: 2,
			});
			expect(run.sent).toEqual([]);
			expect(asked[0]).toMatchObject({ teach: false, declaresShow: true });
			expect(asked[1]).toMatchObject({ teach: true });
		} finally {
			cloudPlan = undefined;
		}
	},
);

test("a control replaced late on a still screen is not clicked", () =>
	replay("panel", { step: "click", change: "lateContent" }, "runs"));

test("two windows: a target found by its place next to another is still known once that item is out of view", async () => {
	const seen: string[] = [];
	// Only the first picture shows both items. Afterwards the planner has
	// nothing but its own record to tell what it opened.
	const checks: boolean[] = [];
	cloudPlan = async ({ timeline }) => {
		checks.push(!!timeline?.checking);
		const context = (timeline?.entries ?? [])
			.map((entry) => entry.text ?? "")
			.join("\n");
		seen.push(context);
		// Named in the plan and followed by the record of that step being sent.
		const opened = context.includes("double_click: Orchid\ndouble click at ");
		return {
			step: {
				action: opened ? "done" : "double_click",
				text: opened ? "Orchid is open." : "Orchid",
				x: opened ? 0 : 51,
				y: opened ? 0 : 24,
				x2: 0,
				y2: 0,
				routineEdit: true,
			},
			then: Promise.resolve([] as unknown[]),
		};
	};
	try {
		const run = await twoWindows({
			task: "Open the folder immediately to the right of Marble.",
			plan: [],
			switches: [],
			navigates: true,
		});
		expect(run.sent).toEqual(["Orchid"]);
		expect(seen[0]).not.toContain("Orchid");
		expect(run.status).toContain("Orchid is open.");
		// The picture changed, so the check was asked beside the second plan.
		expect(checks).toEqual([false, false, true]);
	} finally {
		cloudPlan = undefined;
	}
});

// A value read from a picture can be wrong while the receipt after typing is
// right. Each case names the source, what the planner wrote and what went out.
const fromSafari =
	"Read the reference phrase from Safari into the open TextEdit note.";
const checked = "done: Text inserted.";
const unconfirmed = "could not check it against its source";
for (const [name, source, plans, typed, status, task, copied] of [
	[
		"a correct value",
		"Cobalt Meadow 481",
		["Cobalt Meadow 481"],
		"Cobalt Meadow 481",
		checked,
	],
	[
		"a real trailing zero",
		"Lantern 7350",
		["Lantern 7350"],
		"Lantern 7350",
		checked,
	],
	[
		"a misread value read again",
		"Cobalt Meadow 481",
		["Cobalt Meadow 4810", "Cobalt Meadow 481"],
		"Cobalt Meadow 481",
		checked,
	],
	[
		"a digit added twice",
		"Cobalt Meadow 481",
		["Cobalt Meadow 4810", "Cobalt Meadow 4810"],
		undefined,
		"Not typed",
	],
	[
		"a wrong letter",
		"Amber Shore",
		["Amber Shora", "Amber Shora"],
		undefined,
		"Not typed",
	],
	[
		"a value unlike the source",
		"Cobalt Meadow 481",
		["Two other words", "Two other words"],
		undefined,
		"Not typed",
	],
	[
		"a value whose source can't be read",
		undefined,
		["Cobalt Meadow 4810", "Cobalt Meadow 4810"],
		undefined,
		"Not typed",
	],
	[
		"a value read again once its source can be read",
		undefined,
		["Cobalt Meadow 4810", "Cobalt Meadow 481"],
		"Cobalt Meadow 481",
		checked,
	],
	[
		"a piece of a longer identifier",
		"Reference AB-12-9",
		["AB-12", "AB-12"],
		undefined,
		"Not typed",
		undefined,
		true,
	],
	[
		"a copied word the request happens to use",
		"unrelated",
		["phrase", "phrase"],
		undefined,
		"Not typed",
		undefined,
		true,
	],
	[
		"a composed summary",
		"Cobalt Meadow 481 arrives on Friday after the warehouse count.",
		["Delivery due Friday"],
		"Delivery due Friday",
		unconfirmed,
		"Summarize the message from Safari and paste your summary into TextEdit.",
		false,
	],
] as const)
	// The private mark hides what was typed; it must not skip the source check.
	for (const marked of [false, true])
		test(`two windows: typing ${name}${marked ? " into a private field" : ""}`, async () => {
			privateField = marked;
			log.mockClear();
			const planned: string[] = [...plans];
			windowTexts = source ? [source] : [];
			const later = name.includes("once its source can be read");
			textReads.length = 0;
			noteInput = (action) => (action === "type" ? "Text inserted." : "");
			const contexts: string[] = [];
			cloudPlan = async ({ timeline }) => {
				const context = (timeline?.entries ?? [])
					.map((entry) => entry.text ?? "")
					.join("\n");
				contexts.push(context);
				const opened = context.includes("Brought TextEdit");
				const text = opened ? planned.shift() : undefined;
				if (later && planned.length === 0) windowTexts = ["Cobalt Meadow 481"];
				const action = text ? "type" : opened ? "done" : "open_app";
				return {
					step: {
						action,
						text: text ?? (opened ? "The phrase is there." : "TextEdit"),
						x: text ? 51 : 0,
						y: text ? 24 : 0,
						x2: 0,
						y2: 0,
						routineEdit: true,
						// The planner's own claim that typing finishes the task.
						completes: !!text,
						...(copied !== undefined && { copied }),
					},
					then: Promise.resolve([]),
				};
			};
			try {
				const run = await twoWindows({
					task: task ?? fromSafari,
					plan: [],
					switches: ["ok"],
				});
				expect(run.sent.filter((sent) => sent !== "TextEdit")).toEqual(
					typed ? [typed] : [],
				);
				expect(run.status).toContain(status);
				if (status !== checked) expect(run.status).not.toContain("done:");
				// Only the named source and the window the task came from: never
				// the window typed into, here 32.
				expect(textReads[0]!.slice(2)).toEqual([
					"32",
					"app:Safari",
					"window:30",
				]);
				// Neither the log, the status nor what the planner hears back holds
				// the proposed text.
				const told = [...log.mock.calls.flat(), run.status].join("\n");
				for (const plan of plans) expect(told).not.toContain(plan);
				// Text that was held back is not repeated to the planner either.
				for (const plan of plans)
					if (plan !== typed) expect(contexts.join("\n")).not.toContain(plan);
			} finally {
				cloudPlan = undefined;
				windowTexts = [];
				privateField = false;
			}
		});

test("two windows: composing from an unread source is typed, not called checked", async () => {
	noteInput = (action) => (action === "type" ? "Text inserted." : "");
	let typed = false;
	cloudPlan = async ({ timeline }) => {
		const opened = (timeline?.entries ?? []).some((entry) =>
			entry.text?.includes("Brought TextEdit"),
		);
		const write = opened && !typed;
		if (write) typed = true;
		return {
			step: {
				action: write ? "type" : opened ? "done" : "open_app",
				text: write
					? "Thanks, Friday works"
					: opened
						? "Reply written."
						: "TextEdit",
				x: write ? 51 : 0,
				y: write ? 24 : 0,
				x2: 0,
				y2: 0,
				routineEdit: true,
				copied: false,
				completes: write,
			},
			then: Promise.resolve([]),
		};
	};
	try {
		const run = await twoWindows({
			task: "Write a reply to the message from Safari in the open TextEdit note.",
			plan: [],
			switches: ["ok"],
		});
		expect(run.sent).toContain("Thanks, Friday works");
		expect(run.status).toContain(unconfirmed);
	} finally {
		cloudPlan = undefined;
	}
});

test("two windows: composing with no other app named reads no window", async () => {
	textReads.length = 0;
	noteInput = (action) => (action === "type" ? "Text inserted." : "");
	cloudPlan = async () => ({
		step: {
			action: "type",
			text: "Notes for Friday",
			copied: false,
			x: 51,
			y: 24,
			x2: 0,
			y2: 0,
			routineEdit: true,
			completes: true,
		},
		then: Promise.resolve([]),
	});
	try {
		const run = await twoWindows({
			task: "Write a title for my Friday notes.",
			plan: [],
			switches: [],
		});
		expect(run.sent).toEqual(["Notes for Friday"]);
		expect(run.status).toContain("done: Text inserted.");
		expect(textReads).toEqual([]);
	} finally {
		cloudPlan = undefined;
	}
});

test("two windows: an unreadable tail looks again without typing the same text twice", async () => {
	noteInput = (action) => (action === "type" ? "Text inserted." : "");
	let plans = 0;
	cloudPlan = async ({ timeline }) => {
		if (!timeline?.checking) plans++;
		return {
			step: {
				action: "type",
				text: "Draft for Monday",
				copied: false,
				x: 51,
				y: 24,
				x2: 0,
				y2: 0,
				routineEdit: true,
				completes: true,
			},
			then: Promise.resolve(undefined),
		};
	};
	try {
		const run = await twoWindows({
			task: "Write a title for my Monday notes and move to the next field.",
			plan: [],
			switches: [],
		});
		expect(plans).toBeGreaterThan(1);
		expect(run.sent).toEqual(["Draft for Monday"]);
		expect(run.status).toContain("That text was already inserted.");
	} finally {
		cloudPlan = undefined;
	}
});

const taxSlip = "Tax due 3714 USD. Order Rv8mark-7392-506.";
const taxTransfer =
	"Write the tax due from the other window into the open TextEdit note.";
const numericHold = "Not typed: I could not confirm the number";
const numericDone = "done: The note is written.";
const quantityReplays: {
	name: string;
	task?: string;
	source?: App;
	read: string[];
	text: string;
	copied?: boolean[];
	sent?: boolean;
	paste?: boolean;
	status: string;
}[] = [
	{
		name: "extra zero in a sentence",
		read: [taxSlip],
		text: "The tax due is 37140 USD.",
		status: numericHold,
	},
	{
		name: "extra zero with a named source",
		task: taxTransfer.replace("the other window", "Safari"),
		read: [taxSlip],
		text: "The tax due is 37140 USD.",
		status: numericHold,
	},
	{
		name: "number from an unreadable source",
		read: [],
		text: "37140",
		status: numericHold,
	},
	{
		name: "retry via an unchecked clipboard value",
		read: [],
		text: "37140",
		copied: [false],
		paste: true,
		status: "Not pasted: I could not confirm the number",
	},
	{
		name: "double zero in place of zero",
		read: ["Tax due 0"],
		text: "00",
		status: numericHold,
	},
	{
		name: "exact zero",
		read: ["Tax due 0"],
		text: "0",
		sent: true,
		status: numericDone,
	},
	{
		name: "bare near miss",
		read: [taxSlip],
		text: "37140",
		status: "Not typed:",
	},
	{
		name: "exact bare number",
		read: [taxSlip],
		text: "3714",
		sent: true,
		status: numericDone,
	},
	{
		name: "correct sentence with a mistaken copied flag, then corrected",
		read: [taxSlip],
		text: "The tax due is 3714 USD.",
		copied: [true, false],
		sent: true,
		status: numericDone,
	},
	{
		name: "wrong sentence marked copied, then reclassified",
		read: [taxSlip],
		text: "The tax due is 37140 USD.",
		copied: [true, false],
		status: numericHold,
	},
	{
		name: "unseen currency with windows switched",
		source: "TextEdit",
		task: "Put the balance from the other window into the open Safari field.",
		read: ["Balance 7 KWD"],
		text: "The balance is 7 BHD.",
		status: numericHold,
	},
	{
		name: "exact short amount with windows switched",
		source: "TextEdit",
		task: "Put the balance from the other window into the open Safari field.",
		read: ["Balance KWD 7"],
		text: "The balance is 7 KWD.",
		sent: true,
		status: numericDone,
	},
	{
		name: "composition with an unrelated window",
		task: "Write a short payment reminder into the open TextEdit note.",
		read: [taxSlip],
		text: "Please pay within 14 days.",
		sent: true,
		status: numericDone,
	},
	{
		name: "text explicitly supplied by the person",
		task: 'Type "37140" into TextEdit, then use the amount from the other window.',
		read: [taxSlip],
		text: "37140",
		sent: true,
		status: numericDone,
	},
	{
		name: "unclear source-dependent phrasing does not claim verification",
		task: "Write a reply using the tax due from the other window in the open TextEdit note.",
		read: [taxSlip],
		text: "The tax due is 37140 USD.",
		sent: true,
		status: unconfirmed,
	},
];

for (const scenario of quantityReplays)
	for (const marked of [false, true])
		for (const cards of [false, true])
			test(`numeric transfer: ${scenario.name} (${marked ? "private" : "ordinary"}, ${cards ? "cards" : "no cards"})`, async () => {
				const source = scenario.source ?? "Safari";
				const destination = source === "Safari" ? "TextEdit" : "Safari";
				const task = scenario.task ?? taxTransfer;
				const bodies: string[] = [];
				privateField = marked;
				windowTexts = scenario.read;
				textReads.length = 0;
				log.mockClear();
				try {
					const run = await twoWindows({
						task,
						source,
						plan: [
							{ app: source, action: "open_app", text: destination },
							...(
								scenario.copied ?? (scenario.sent ? [false] : [false, false])
							).map((copied): Turn => ({
								app: destination,
								action: "type",
								text: scenario.text,
								copied,
							})),
							...(scenario.paste
								? (["cmd+c", "cmd+v"] as const).map((text): Turn => ({
										app: destination,
										action: "press",
										text,
									}))
								: []),
							{
								app: destination,
								action: "done",
								text: "The note is written.",
							},
						],
						switches: ["ok"],
						cards,
						bodies,
						copies: scenario.paste ? ["new-clipboard-value"] : undefined,
					});
					expect(run.pictured.slice(0, 2)).toEqual([source, destination]);
					if (!task.includes(scenario.text)) {
						expect(textReads[0]!.slice(2)).toContain(
							`window:${windows[source].window}`,
						);
						expect(textReads[0]![2]).toBe(String(windows[destination].window));
					}
					expect(run.status).toContain(scenario.status);
					expect(run.status.includes("done:")).toBe(
						scenario.status === numericDone,
					);
					const sent = [
						destination,
						...(scenario.sent ? [scenario.text] : []),
						...(scenario.paste ? ["cmd+c"] : []),
					];
					expect(run.sent).toEqual(sent);
					await Bun.sleep(400);
					expect(inputs.map(({ action, text }) => text || action)).toEqual(
						sent,
					);
					expect(run.pasted).toEqual([]);
					const shown = [...run.steps, ...run.cards, run.status].join("\n");
					const logs = log.mock.calls.flat().join("\n");
					expect([...bodies, shown, logs].join("\n")).not.toContain("Rv8mark");
					expect([...bodies, shown, logs].join("\n")).not.toContain(
						"new-clipboard-value",
					);
					if (scenario.text.length > 2 && !task.includes(scenario.text)) {
						expect(logs).not.toContain(scenario.text);
						if (marked || !scenario.sent)
							expect([...bodies, shown].join("\n")).not.toContain(
								scenario.text,
							);
					}
					if (scenario.copied?.[0] && scenario.sent)
						expect(bodies.join("\n")).toContain("retry with copied=false");
				} finally {
					privateField = false;
					windowTexts = [];
					fixtureClipboard = "";
				}
			});

// A private field's text must not come back to the planner as step history.
for (const [how, afterPause, receipt] of [
	["on the next turn", undefined, "Text inserted."],
	["after a pause during typing", "continue", "Text inserted."],
	["in new words over a paused task", "command", "Text inserted."],
	[
		"in a receipt for a changed word",
		undefined,
		"Text inserted. macOS changed “Zq7mark” to “Zq7Mark”.",
	],
	["in a step that was not sent", undefined, undefined],
] as const)
	for (const marked of [true, false])
		test(`two windows: ${marked ? "private" : "ordinary"} typed text ${how} ${marked ? "stays out of" : "is in"} the step history`, async () => {
			privateField = marked;
			windowTexts = ['Zq7mark "ü"'];
			const bodies: string[] = [];
			try {
				const run = await twoWindows({
					task: "Write a short note from Safari into the open TextEdit note.",
					plan: [
						{ app: "Safari", action: "open_app", text: "TextEdit" },
						{ app: "TextEdit", action: "type", text: 'Zq7mark "ü"' },
						{ app: "TextEdit", action: "done", text: "The note is written." },
					],
					switches: ["ok"],
					receipt,
					moved: !receipt,
					afterPause,
					bodies,
				});
				// Sent once, and the steps before it are still told.
				expect(run.sent).toEqual(["TextEdit", 'Zq7mark "ü"']);
				const later = bodies.slice(2);
				expect(later.length).toBeGreaterThan(0);
				expect(later.some((body) => body.includes("Type in TextEdit"))).toBe(
					true,
				);
				expect(later.filter((body) => /zq7mark/i.test(body)).length).toBe(
					marked ? 0 : later.length,
				);
			} finally {
				privateField = false;
				windowTexts = [];
			}
		});

// Private texts read alike in the step history, and must still be told apart.
for (const marked of [true, false])
	for (const repeat of [false, true])
		test(`two windows: ${repeat ? "the same" : "a different"} ${marked ? "private" : "ordinary"} text after two unchanged steps is ${repeat ? "refused" : "typed"}`, async () => {
			privateField = marked;
			log.mockClear();
			const bodies: string[] = [];
			const first = "Zq7mark one";
			const second = repeat ? first : "Vx4mark two";
			try {
				const run = await twoWindows({
					task: "Write two short notes in the open TextEdit note.",
					plan: [
						{ app: "Safari", action: "open_app", text: "TextEdit" },
						{
							app: "TextEdit",
							action: "type",
							text: first,
							copied: false,
						},
						{ app: "TextEdit", action: "press", text: "tab" },
						{
							app: "TextEdit",
							action: "type",
							text: second,
							copied: false,
						},
						{ app: "TextEdit", action: "blocked", text: "Stopping here." },
					],
					switches: ["ok"],
					// No read-back, so the step can count as without effect.
					receipt: "",
					bodies,
				});
				expect(run.sent).toEqual(
					repeat
						? ["TextEdit", first, "tab"]
						: ["TextEdit", first, "tab", second],
				);
				expect(run.status).not.toContain("done:");
				const told = [...bodies, ...log.mock.calls.flat()].join("\n");
				if (marked) expect(told).not.toMatch(/(zq7|vx4)mark/i);
				else expect(told).toMatch(/zq7mark/i);
			} finally {
				privateField = false;
			}
		});

// Pause and Continue keep the repeat check while the target is as it was.
for (const marked of [false, true])
	for (const [name, between, takeover, second, typed] of [
		["the same text", [], { input: "input\n" }, "Zq7mark one", false],
		[
			"the same text after a key",
			["tab"],
			{ input: "input\n" },
			"Zq7mark one",
			false,
		],
		["a different text", [], { input: "input\n" }, "Vx4mark two", true],
		[
			"a different text after a key",
			["tab"],
			{ input: "input\n" },
			"Vx4mark two",
			true,
		],
		[
			"the same text after a pointer move",
			[],
			{ input: "move\n" },
			"Zq7mark one",
			false,
		],
		[
			"the same text after a late write",
			[],
			{ input: "move\n", change: "screen" },
			"Zq7mark one",
			false,
		],
		[
			"the same text after the person's edit",
			[],
			{ input: "input\n", change: "screen" },
			"Zq7mark one",
			true,
		],
		[
			"the same text after keys moved the cursor",
			["tab"],
			{ input: "input\n", change: "focus" },
			"Zq7mark one",
			true,
		],
	] as const)
		test(`two windows: after Continue, ${name} is ${typed ? "typed" : "refused"}${marked ? " in a private field" : ""}`, async () => {
			privateField = marked;
			log.mockClear();
			const focus = fixtureFocus;
			const bodies: string[] = [];
			const first = "Zq7mark one";
			const type = (text: string): Turn => ({
				app: "TextEdit",
				action: "type",
				text,
				copied: false,
			});
			const plan: Turn[] = [
				{ app: "Safari", action: "open_app", text: "TextEdit" },
				type(first),
				...between.map((text): Turn => ({
					app: "TextEdit",
					action: "press",
					text,
				})),
				// Answered while the person takes over, so never sent.
				type(second),
				type(second),
				{ app: "TextEdit", action: "blocked", text: "Stopping here." },
			];
			try {
				const run = await twoWindows({
					task: "Write two short notes in the open TextEdit note.",
					plan,
					switches: ["ok"],
					receipt: "",
					takeover: { at: 3 + between.length, ...takeover },
					bodies,
				});
				const sent = [
					"TextEdit",
					first,
					...between,
					...(typed ? [second] : []),
				];
				expect(run.sent).toEqual(sent);
				await Bun.sleep(300);
				expect(inputs.map(({ action, text }) => text || action)).toEqual(sent);
				const told = [...bodies, ...log.mock.calls.flat()].join("\n");
				if (marked) expect(told).not.toMatch(/(zq7|vx4)mark/i);
			} finally {
				privateField = false;
				fixtureFocus = focus;
			}
		});

// A held step sent nothing, so it says nothing about the steps before it.
const note = "Zq7mark one";
const copy = (text: string): Turn => ({
	app: "TextEdit",
	action: "type",
	text,
	copied: true,
});
for (const [held, source, holds, next, typed] of [
	["a misread value", "Cobalt Meadow 481", [copy("Cobalt Meadow 4810")], note],
	["a value with no source to read", undefined, [copy("Vx4mark two")], note],
	[
		"a misread value and a step that is not possible",
		"Cobalt Meadow 481",
		[
			copy("Cobalt Meadow 4810"),
			{ app: "TextEdit", action: "type", text: "Vx4mark\ntwo" },
		],
		note,
	],
	[
		"a misread value",
		"Cobalt Meadow 481",
		[copy("Cobalt Meadow 4810")],
		"Cobalt Meadow 481",
		"Cobalt Meadow 481",
	],
	[
		"a value missing its last zero",
		"Lantern 7350",
		[copy("Lantern 735")],
		"Lantern 7350",
		"Lantern 7350",
	],
] as const)
	for (const marked of [false, true])
		test(`two windows: after ${held} is held, ${typed ? "its correction is typed" : "an unchanged text is not typed again"}${marked ? " in a private field" : ""}`, async () => {
			privateField = marked;
			log.mockClear();
			windowTexts = source ? [source] : [];
			const bodies: string[] = [];
			try {
				const run = await twoWindows({
					task: "Write two short notes from Safari into the open TextEdit note.",
					plan: [
						{ app: "Safari", action: "open_app", text: "TextEdit" },
						{ app: "TextEdit", action: "type", text: note, copied: false },
						{ app: "TextEdit", action: "press", text: "tab" },
						...holds,
						typed
							? copy(next)
							: { app: "TextEdit", action: "type", text: next, copied: false },
						{ app: "TextEdit", action: "blocked", text: "Stopping here." },
					],
					switches: ["ok"],
					// No read-back, so the step can count as without effect.
					receipt: "",
					bodies,
				});
				const sent = ["TextEdit", note, "tab", ...(typed ? [typed] : [])];
				expect(run.sent).toEqual(sent);
				// Nothing arrives at the destination after the task has ended.
				await Bun.sleep(300);
				expect(inputs.map(({ action, text }) => text || action)).toEqual(sent);
				expect(run.status).not.toContain("done:");
				const told = [...bodies, ...log.mock.calls.flat()].join("\n");
				for (const hold of holds)
					if (!typed?.includes(hold.text!))
						expect(told).not.toContain(hold.text);
				if (marked) expect(told).not.toMatch(/(zq7|vx4)mark/i);
			} finally {
				privateField = false;
				windowTexts = [];
			}
		});

// A value held by the source check was never typed, so nothing is done.
const claim: Turn = {
	app: "TextEdit",
	action: "done",
	text: "The note is written.",
};
for (const [held, source, value] of [
	["a misread value", "Cobalt Meadow 481", "Cobalt Meadow 4810"],
	["a value with no source to read", undefined, "Vx4mark two"],
] as const)
	for (const marked of [false, true])
		for (const earlier of [false, true])
			test(`two windows: a claim of done after ${held} is held is not done${earlier ? ", also after an earlier text" : ""}${marked ? " in a private field" : ""}`, async () => {
				privateField = marked;
				log.mockClear();
				windowTexts = source ? [source] : [];
				const bodies: string[] = [];
				const typed = earlier ? [note, "tab"] : [];
				try {
					const run = await twoWindows({
						task: "Write two short notes from Safari into the open TextEdit note.",
						plan: [
							{ app: "Safari", action: "open_app", text: "TextEdit" },
							...(earlier
								? ([
										{
											app: "TextEdit",
											action: "type",
											text: note,
											copied: false,
										},
										{ app: "TextEdit", action: "press", text: "tab" },
									] as const)
								: []),
							copy(value),
							// It insists, also on a new picture.
							claim,
							claim,
						],
						switches: ["ok"],
						bodies,
					});
					await Bun.sleep(300);
					expect(run.status).toContain(
						earlier ? "I sent some text input" : "Not typed:",
					);
					expect(run.status).not.toContain("done:");
					expect(inputs.map(({ action, text }) => text || action)).toEqual([
						"TextEdit",
						...typed,
					]);
					const told = [...bodies, ...log.mock.calls.flat()].join("\n");
					expect(told).not.toContain(value);
					if (marked) expect(told).not.toMatch(/(zq7|vx4)mark/i);
				} finally {
					privateField = false;
					windowTexts = [];
				}
			});

// The claim stands once the corrected value, or a composed text, went out.
for (const [how, source, value, fixed, task] of [
	[
		"the corrected value",
		"Lantern 7350",
		"Lantern 735",
		copy("Lantern 7350"),
		"Write a short note from Safari into the open TextEdit note.",
	],
	[
		"the same text declared composed",
		undefined,
		note,
		{ app: "TextEdit", action: "type", text: note, copied: false },
		// Names no source, so nothing is left unchecked.
		"Write a short note into the open TextEdit note.",
	],
] as const)
	for (const marked of [false, true])
		for (const early of [false, true])
			test(`two windows: done stands after a held value and then ${how}${early ? ", claimed once too early" : ""}${marked ? " in a private field" : ""}`, async () => {
				privateField = marked;
				windowTexts = source ? [source] : [];
				try {
					const run = await twoWindows({
						task,
						plan: [
							{ app: "Safari", action: "open_app", text: "TextEdit" },
							copy(value),
							...(early ? [claim] : []),
							fixed,
							claim,
							claim,
						],
						switches: ["ok"],
					});
					await Bun.sleep(300);
					expect(run.status).toContain("done: The note is written.");
					expect(inputs.map(({ action, text }) => text || action)).toEqual([
						"TextEdit",
						fixed.text!,
					]);
				} finally {
					privateField = false;
					windowTexts = [];
				}
			});

// Only the held value itself, delivered, lets the task be done: another text
// or paste in the meantime says nothing about it.
const both = "Cobalt Meadow 481\nLantern 7350\nOrder 4810\nOrder 4811";
const press = (text: string): Turn => ({
	app: "TextEdit",
	action: "press",
	text,
});
const inSafari = (action: Turn["action"], text: string): Turn => ({
	app: "Safari",
	action,
	text,
});

const previousClipboard = "Qk8mark previous clipboard";
const freshClipboard = "Wj3mark fresh clipboard";
const copyInNote = [
	inSafari("open_app", "TextEdit"),
	press("cmd+c"),
	press("cmd+v"),
];
for (const [scenario, copies, plan, sent, pastes, done] of [
	[
		"ineffective first copy",
		[undefined],
		copyInNote,
		["TextEdit", "cmd+c"],
		0,
		false,
	],
	[
		"fresh first copy",
		[freshClipboard],
		copyInNote,
		["TextEdit", "cmd+c", "cmd+v"],
		1,
		true,
	],
	[
		"ineffective second copy",
		[freshClipboard, undefined],
		[
			...firstValue,
			{ app: "TextEdit", action: "open_app", text: "Safari" },
			...firstValue,
		],
		["cmd+c", "TextEdit", "cmd+v", "Safari", "cmd+c", "TextEdit"],
		1,
		false,
	],
] as const)
	for (const marked of [false, true])
		for (const cards of [false, true])
			test(`two windows: clipboard freshness, ${scenario}${cards ? " with cards" : ""}${marked ? " in a private field" : ""}`, async () => {
				fixtureClipboard = previousClipboard;
				privateField = marked;
				const bodies: string[] = [];
				try {
					const run = await twoWindows({
						task: transfer,
						plan: [...plan, claim, claim],
						switches: ["ok", "ok", "ok"],
						cards,
						copies: [...copies],
						bodies,
					});
					expect(run.sent).toEqual([...sent]);
					expect(run.pasted).toHaveLength(pastes);
					expect(run.pasted.every((text) => text === freshClipboard)).toBe(
						true,
					);
					expect(run.status).toContain(
						done ? "done: The note is written." : "Not pasted:",
					);
					expect(run.status.includes("done:")).toBe(done);
					const visible = [
						...bodies,
						...log.mock.calls.flat(),
						run.status,
						...run.steps,
					].join("\n");
					expect(/Qk8mark|Wj3mark/.test(visible)).toBe(false);
				} finally {
					privateField = false;
					fixtureClipboard = "";
				}
			});

for (const [how, source, steps, sent, done, copies] of [
	[
		"a second value",
		both,
		[copy("Cobalt Meadow 4810"), copy("Lantern 7350")],
		["Lantern 7350"],
		false,
	],
	[
		"a second value, the first with no source to read",
		undefined,
		[
			copy("Vx4mark two"),
			{ app: "TextEdit", action: "type", text: note, copied: false },
		],
		[note],
		false,
	],
	[
		"a second value nearly like the held one",
		both,
		[copy("Order 4817"), copy("Order 4811")],
		["Order 4811"],
		false,
	],
	[
		"an unrelated composed text",
		both,
		[
			copy("Cobalt Meadow 4810"),
			{ app: "TextEdit", action: "type", text: "Thank you", copied: false },
		],
		["Thank you"],
		false,
	],
	[
		"two held values and one corrected",
		both,
		[copy("Cobalt Meadow 4810"), copy("Lantern 735"), copy("Lantern 7350")],
		[],
		false,
	],
	[
		"a paste with nothing copied",
		both,
		[copy("Cobalt Meadow 4810"), press("cmd+v")],
		[],
		false,
	],
	[
		"a paste after a copy that took nothing",
		both,
		[copy("Cobalt Meadow 4810"), press("cmd+c"), press("cmd+v")],
		["cmd+c"],
		false,
		[undefined],
	],
	[
		"a paste of another copied value",
		both,
		[copy("Cobalt Meadow 4810"), press("cmd+c"), press("cmd+v")],
		["cmd+c", "cmd+v"],
		false,
		["Lantern 7350"],
	],
	[
		"a paste of the held value",
		both,
		[copy("Cobalt Meadow 4810"), press("cmd+c"), press("cmd+v")],
		["cmd+c", "cmd+v"],
		true,
		["Cobalt Meadow 481"],
	],
	[
		"the held value after a second one",
		both,
		[
			copy("Cobalt Meadow 4810"),
			copy("Lantern 7350"),
			press("tab"),
			copy("Cobalt Meadow 481"),
		],
		["Lantern 7350", "tab", "Cobalt Meadow 481"],
		true,
	],
	[
		"the same text, now declared composed",
		undefined,
		[
			copy("Vx4mark two"),
			{
				app: "TextEdit",
				action: "type",
				text: "Vx4mark two",
				copied: false,
			},
		],
		["Vx4mark two"],
		true,
	],
] as const)
	for (const marked of [false, true])
		for (const cards of [false, true])
			test(`two windows: after a held value, ${how} ${done ? "is" : "is not"} done${cards ? " with cards" : ""}${marked ? " in a private field" : ""}`, async () => {
				privateField = marked;
				log.mockClear();
				windowTexts = source ? [source] : [];
				fixtureClipboard = "Qk8mark private clipboard";
				const bodies: string[] = [];
				try {
					const run = await twoWindows({
						task: source
							? "Write the notes from Safari into the open TextEdit note."
							: "Write a short note into the open TextEdit note.",
						plan: [inSafari("open_app", "TextEdit"), ...steps, claim, claim],
						switches: ["ok", "ok", "ok"],
						cards,
						copies: copies ? [...copies] : undefined,
						bodies,
					});
					await Bun.sleep(300);
					if (done) expect(run.status).toContain("done: The note is written.");
					else {
						expect(run.status).toContain(
							sent.some((text) => text !== "cmd+c")
								? "I sent some text input"
								: "Not typed:",
						);
						expect(run.status).not.toContain("done:");
					}
					const went = ["TextEdit", ...sent];
					expect(inputs.map(({ action, text }) => text || action)).toEqual(
						went,
					);
					// The person's clipboard never reaches the note.
					expect(run.pasted.join()).not.toContain("Qk8mark");
					const told = [...bodies, ...log.mock.calls.flat()].join("\n");
					expect(told).not.toContain("Qk8mark");
					expect([run.status, ...run.steps].join("\n")).not.toContain(
						"Qk8mark",
					);
					for (const step of steps as readonly Turn[])
						if (step.action === "type" && !went.includes(step.text!))
							expect(told).not.toContain(step.text);
					if (marked) expect(told).not.toMatch(/(zq7|vx4)mark/i);
				} finally {
					privateField = false;
					windowTexts = [];
					fixtureClipboard = "";
				}
			});

const orderRequest =
	"Write the order number from the other window into the open TextEdit note.";
const namedOrderRequest = orderRequest.replace("the other window", "Safari");
const ordinalOrderRequest = (ordinal: "first" | "second") =>
	`Copy the ${ordinal} order number from Safari into the open TextEdit note.`;
const orderPrefix = "Rv8mark-7392";
const firstOrder = `${orderPrefix}-506`;
const nextOrder = `${orderPrefix}-508`;
const otherPrefix = "Ty4code/2716";
const otherOrder = `${otherPrefix}\u201167294`;
const alternateOrder = `${otherPrefix}\u201168125`;
const composedOrder = `Order received: ${firstOrder}.`;
const compose = (text: string): Turn => ({ ...copy(text), copied: false });

for (const [scenario, task, sources, steps, sent, held] of [
	[
		"misclassified fragment",
		orderRequest,
		[firstOrder],
		[compose(orderPrefix)],
		[],
		true,
	],
	[
		"misclassified fragment from a named app",
		namedOrderRequest,
		[firstOrder],
		[compose(orderPrefix)],
		[],
		true,
	],
	[
		"misclassified fragment with other separators",
		orderRequest,
		[otherOrder],
		[compose(otherPrefix)],
		[],
		true,
	],
	[
		"unique correction",
		orderRequest,
		[firstOrder],
		[compose(orderPrefix), copy(firstOrder)],
		[firstOrder],
		true,
	],
	[
		"unique short correction",
		namedOrderRequest,
		[firstOrder],
		[copy("Rv8"), copy(firstOrder)],
		[firstOrder],
		true,
	],
	[
		"shared prefix when asked for first",
		ordinalOrderRequest("first"),
		[`${firstOrder} and ${nextOrder}`],
		[copy(orderPrefix), copy(nextOrder)],
		[],
		true,
	],
	[
		"shared prefix when asked for second",
		ordinalOrderRequest("second"),
		[`${firstOrder} and ${nextOrder}`],
		[copy(orderPrefix), copy(nextOrder)],
		[],
		true,
	],
	[
		"shared short fragment in reversed order",
		ordinalOrderRequest("first"),
		[`${nextOrder} and ${firstOrder}`],
		[copy("Rv8"), copy(nextOrder)],
		[],
		true,
	],
	[
		"shared prefix next to punctuation",
		namedOrderRequest,
		[`(${otherOrder},${alternateOrder})`],
		[copy(otherPrefix), copy(alternateOrder)],
		[],
		true,
	],
	[
		"shared suffix with different separators in separate windows",
		orderRequest,
		[otherOrder, "Ty4code_9462.67294"],
		[copy("67294"), copy(otherOrder)],
		[],
		true,
	],
	[
		"requested prefix",
		namedOrderRequest.replace("order number", "prefix of the order number"),
		[`${firstOrder} and ${nextOrder}`],
		[compose(orderPrefix)],
		[orderPrefix],
		false,
	],
	[
		"direct exact value with alternatives visible",
		ordinalOrderRequest("second"),
		[`${firstOrder} and ${nextOrder}`],
		[copy(nextOrder)],
		[nextOrder],
		false,
	],
	[
		"composed note",
		"Write a short note confirming receipt of the order from the other window into TextEdit.",
		[firstOrder],
		[compose(composedOrder)],
		[composedOrder],
		false,
	],
	[
		"explicit text",
		`Write ${orderPrefix} into the open TextEdit note.`,
		[firstOrder],
		[compose(orderPrefix)],
		[orderPrefix],
		false,
	],
] as const)
	for (const marked of [false, true])
		for (const cards of [false, true])
			test(`order identifier: ${scenario} (${marked ? "private" : "ordinary"}, ${cards ? "cards" : "no cards"})`, async () => {
				privateField = marked;
				windowTexts = [...sources];
				textReads.length = 0;
				log.mockClear();
				const bodies: string[] = [];
				try {
					const run = await twoWindows({
						task,
						plan: [inSafari("open_app", "TextEdit"), ...steps, claim, claim],
						switches: ["ok"],
						cards,
						bodies,
					});
					const expected = ["TextEdit", ...sent];
					expect(run.sent).toEqual(expected);
					await Bun.sleep(300);
					expect(inputs.map(({ action, text }) => text || action)).toEqual(
						expected,
					);
					expect(run.pasted).toEqual([]);
					if (scenario !== "explicit text") {
						expect(textReads[0]?.slice(2)).toEqual(
							task.includes("Safari")
								? ["32", "app:Safari", "window:30"]
								: ["32", "window:30"],
						);
					}
					const done = !held || scenario.startsWith("unique ");
					expect(run.status).toContain(
						done ? "done: The note is written." : "Not typed:",
					);
					expect(run.status.includes("done:")).toBe(done);
					const visible = [run.status, ...run.steps, ...run.cards];
					const logs = log.mock.calls.flat().join("\n");
					expect(logs).not.toMatch(/Rv8mark|Ty4code/i);
					if (held) {
						expect(bodies.join("\n")).toContain("Not typed:");
						let told = [...bodies, ...visible].join("\n");
						for (const text of sent) told = told.replaceAll(text, "");
						for (const step of steps)
							if (!sent.some((text) => text === step.text))
								expect(told).not.toContain(step.text!);
					}
					if (marked && scenario !== "explicit text")
						expect([...bodies, ...visible].join("\n")).not.toMatch(
							/Rv8mark|Ty4code/i,
						);
				} finally {
					privateField = false;
					windowTexts = [];
				}
			});

const partialId = "Kv9mark-5817";
const wholeId = `${partialId}-204`;
const shortExtension = `${partialId}-2`;
const secondId = "Jv8mark-1350-642";
const sentenceWithId = `The reference is ${wholeId}.`;
for (const [name, source, steps, sent, done, pasted] of [
	["whole source value", wholeId, [copy(wholeId)], [wholeId], true, undefined],
	["direct whole value", wholeId, [], [wholeId], true, undefined],
	[
		"different source value",
		`${wholeId}\n${secondId}`,
		[copy(secondId)],
		[secondId],
		false,
		undefined,
	],
	[
		"composed sentence",
		wholeId,
		[{ ...copy(sentenceWithId), copied: false }],
		[sentenceWithId],
		false,
		undefined,
	],
	[
		"unseen whole value",
		wholeId,
		[copy(`${partialId}-903`)],
		[],
		false,
		undefined,
	],
	[
		"ambiguous paste",
		`${wholeId} and ${partialId}-208`,
		[press("cmd+c"), press("cmd+v")],
		["cmd+c"],
		false,
		wholeId,
	],
	[
		"pasted source value",
		wholeId,
		[press("cmd+c"), press("cmd+v")],
		["cmd+c", "cmd+v"],
		false,
		wholeId,
	],
	[
		"pasted short extension",
		shortExtension,
		[press("cmd+c"), press("cmd+v")],
		["cmd+c", "cmd+v"],
		false,
		shortExtension,
	],
] as const)
	for (const marked of [false, true])
		for (const cards of [false, true])
			test(`identifier debt: ${name} (${marked ? "private" : "ordinary"}, ${cards ? "cards" : "no cards"})`, async () => {
				privateField = marked;
				log.mockClear();
				windowTexts = [source];
				fixtureClipboard = "prior-clipboard";
				const bodies: string[] = [];
				try {
					const run = await twoWindows({
						task: "Copy the reference from Safari into the open TextEdit note.",
						plan: [
							inSafari("open_app", "TextEdit"),
							...(name === "direct whole value"
								? [copy(wholeId)]
								: [copy(partialId)]),
							...steps,
							claim,
							claim,
						],
						switches: ["ok"],
						cards,
						copies: pasted ? [pasted] : undefined,
						bodies,
					});
					await Bun.sleep(300);
					expect(inputs.map(({ action, text }) => text || action)).toEqual([
						"TextEdit",
						...sent,
					]);
					expect(run.pasted).toEqual(
						pasted && sent.some((text) => text === "cmd+v") ? [pasted] : [],
					);
					expect(run.status).toContain(
						done
							? "done: The note is written."
							: name === "ambiguous paste"
								? "Not pasted: I could not tell which source value to use."
								: sent.length
									? "I sent some text input"
									: "Not typed:",
					);
					const shown = [run.status, ...run.steps, ...run.cards].join("\n");
					const logs = log.mock.calls.flat().join("\n");
					const identifier = /[kj]v[98]mark/i;
					expect(identifier.test(logs)).toBe(false);
					const told = [...bodies, logs, shown].join("\n");
					expect(told.replaceAll(wholeId, "").includes(partialId)).toBe(false);
					if (marked || pasted) expect(identifier.test(told)).toBe(false);
				} finally {
					privateField = false;
					windowTexts = [];
					fixtureClipboard = "";
				}
			});

// Text that finishes the typing does not finish a task that still owes a value.
for (const cards of [false, true])
	test(`two windows: a finishing text after a held value is not done${cards ? " with cards" : ""}`, async () => {
		windowTexts = [both];
		noteInput = (action) => (action === "type" ? "Text inserted." : "");
		const texts = ["Cobalt Meadow 4810", "Lantern 7350"];
		cloudPlan = async () => {
			const text = texts.shift();
			return {
				step: {
					action: text ? "type" : "done",
					text: text ?? "The note is written.",
					x: text ? 51 : 0,
					y: text ? 24 : 0,
					x2: 0,
					y2: 0,
					routineEdit: true,
					copied: !!text,
					completes: !!text,
				},
				then: Promise.resolve([]),
			};
		};
		try {
			const run = await twoWindows({
				task: "Write the notes from Safari into the open TextEdit note.",
				plan: [],
				switches: [],
				cards,
			});
			await Bun.sleep(300);
			expect(run.sent).toEqual(["Lantern 7350"]);
			expect(run.status).toContain("I sent some text input");
			expect(run.status).not.toContain("done:");
		} finally {
			cloudPlan = undefined;
			windowTexts = [];
		}
	});

// A takeover pause and Continue forget nothing about the held value. With
// cards, a takeover while planning ends the turn, so there is no Continue.
test("two windows: a second value after a takeover and Continue is not done", async () => {
	windowTexts = [both];
	try {
		const run = await twoWindows({
			task: "Write the notes from Safari into the open TextEdit note.",
			plan: [
				inSafari("open_app", "TextEdit"),
				copy("Cobalt Meadow 4810"),
				// Answered while the person takes over, so never sent.
				copy("Lantern 7350"),
				copy("Lantern 7350"),
				claim,
				claim,
				{ app: "TextEdit", action: "blocked", text: "Stopping here." },
			],
			switches: ["ok"],
			takeover: { at: 3, input: "input\n" },
			bodies: [],
		});
		await Bun.sleep(300);
		expect(run.sent).toEqual(["TextEdit", "Lantern 7350"]);
		expect(run.status).not.toContain("done:");
	} finally {
		windowTexts = [];
	}
}, 12_000);

// Nothing in the request's wording decides this: only the planner's declaration.
for (const [task, copied] of [
	["Put the exact reference shown on the left in the blank field.", true],
	["Mets exactement la référence affichée à gauche dans le champ vide.", true],
	["左に表示されている参照番号を空欄にそのまま入れてください。", true],
	["Rédige un court titre pour mes notes.", false],
] as const)
	test(`two windows: with no source to read, ${copied ? "copied" : "composed"} text is ${copied ? "not typed" : "typed"}: ${task}`, async () => {
		noteInput = (action) => (action === "type" ? "Text inserted." : "");
		cloudPlan = async () => ({
			step: {
				action: "type",
				text: "Cobalt Meadow 4810",
				x: 51,
				y: 24,
				x2: 0,
				y2: 0,
				routineEdit: true,
				completes: true,
				copied,
			},
			then: Promise.resolve([]),
		});
		try {
			const run = await twoWindows({ task, plan: [], switches: [] });
			expect(run.sent).toEqual(copied ? [] : ["Cobalt Meadow 4810"]);
			expect(run.status).toContain(
				copied ? "Not typed" : "done: Text inserted.",
			);
		} finally {
			cloudPlan = undefined;
		}
	});

// The controller with the helper's own target check, on a made-up button.
test.skipIf(process.platform !== "darwin")(
	"a modified activation key and a changed long name send no unapproved key",
	async () => {
		const dir = await mkdtemp(join(tmpdir(), "mac-target-replay-"));
		const binary = join(dir, "check");
		const native = join(root, "native/mac-control");
		// The mock above replaces node:child_process.
		const build = Bun.spawnSync([
			"xcrun",
			"swiftc",
			join(native, "target.swift"),
			join(native, "insertion.swift"),
			join(native, "check/main.swift"),
			"-o",
			binary,
		]);
		expect(build.exitCode, build.stderr.toString()).toBe(0);
		const words = "Send the report to everyone on the list. ".repeat(3);
		const long = ["1.AXTitle=!missing", `1.AXDescription=${words}Ann`];
		async function run(
			keys: string,
			control: string[],
			acts?: "runs",
			change?: string,
		) {
			const button: NonNullable<typeof madeUp> = {
				binary,
				keys,
				control,
				cards: [],
				changed: 0,
			};
			if (change)
				button.waiting = () => {
					button.control = [...control, change];
					button.waiting = undefined;
				};
			madeUp = button;
			try {
				await replay("keptApproval", undefined, acts);
				await until(
					() => log.mock.calls.flat().join("\n").includes("turn timing"),
					"task ended",
					6000,
				);
				return {
					cards: button.cards,
					changed: button.changed,
					keys: inputs.filter(({ action }) => action === "press").length,
				};
			} finally {
				madeUp = undefined;
			}
		}
		try {
			for (const keys of ["shift+space", "cmd+return"]) {
				const allow = ["1.AXTitle=Allow"];
				expect(await run(keys, allow, "runs"), keys).toEqual({
					cards: [],
					changed: 0,
					keys: 0,
				});
				expect(await run(keys, allow), keys).toEqual({
					cards: ["task"],
					changed: 0,
					keys: 0,
				});
			}
			expect(await run("shift+space", long)).toEqual({
				cards: ["task", "once"],
				changed: 0,
				keys: 1,
			});
			// The changed button is refused and asked about again.
			expect(
				await run(
					"shift+space",
					long,
					undefined,
					`1.AXDescription=${words}Bob`,
				),
			).toEqual({
				cards: ["task", "once", "once"],
				changed: 1,
				keys: 1,
			});
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	},
	120_000,
);
for (const acts of [undefined, "runs"] as const)
	test(`caption stop warning: Disconnected, ${acts ? "without" : "with"} cards`, async () => {
		const text =
			"Codex may not have been stopped: one\nThe request was refused.";
		agentJobs = [];
		agentStop = Promise.resolve({
			text,
			stops: { failed: [{ job: "one", text }], stopped: [] },
		});
		try {
			await replay("liveVoice", undefined, acts);
		} finally {
			agentJobs = agentStop = undefined;
		}
	}, 40_000);
for (const acts of [undefined, "runs"] as const)
	for (const end of [
		"Track",
		"Picture",
		"Microphone",
		"Stopped",
		"Typed",
		"Jobs",
	] as const)
		test(
			`caption stop warning: ${end}, ${acts ? "without" : "with"} cards`,
			() => replay(`lessonCaptionStop${end}`, undefined, acts),
			40_000,
		);
for (const acts of [undefined, "runs"] as const)
	for (const end of [
		"Track",
		"Picture",
		"Microphone",
		"Stopped",
		"Dismissed",
		"Retried",
	] as const)
		for (const muted of ["", "Muted"] as const)
			test(
				`voice end warning: ${end}${muted && ", muted"}, ${acts ? "without" : "with"} cards`,
				() => replay(`lessonVoiceEnd${end}${muted}`, undefined, acts),
				40_000,
			);
for (const [idle, onset, acts] of [
	[["[door slams shut"], false, undefined],
	[["[door slams shut"], true, "runs"],
	[["(a heavy lorry rumbling slowly past the open window"], false, "runs"],
	[["*kettle", " hissing and then clicking off"], true, undefined],
] as const)
	test(
		`a note never closed with nothing to cancel keeps the reply (${idle.join("|")}, ${acts ?? "card"})`,
		() =>
			replay("liveVoice", undefined, acts, undefined, undefined, undefined, {
				idle: [...idle],
				onset,
			}),
		20000,
	);
for (const acts of [undefined, "runs"] as const)
	test(
		`idle live voice keeps a fresh reply after a transcriptless onset, ${acts ? "without" : "with"} cards`,
		() =>
			replay(
				"liveVoice",
				undefined,
				acts,
				undefined,
				undefined,
				undefined,
				"idleNoiseReply",
			),
		20000,
	);
for (const acts of [undefined, "runs"] as const)
	test(
		`a negated command on a named job leaves job and task alone, ${acts ? "without" : "with"} cards`,
		() => replay("lessonQueuedNegatedJobs", undefined, acts),
		240_000,
	);
for (const acts of [undefined, "runs"] as const)
	test(
		`job selection and continuation stay off the screen, ${acts ? "without" : "with"} cards`,
		() => replay("lessonQueuedJobSelection", undefined, acts),
		180_000,
	);
test(
	"job handoffs preserve the pending screen task across typing and speech",
	() => replay("lessonQueuedJobStarts", undefined, "runs"),
	45_000,
);
