import type { CliState } from "./cli";
import type { LocalClaudeConnection } from "./local-agent";
import type { LocalModelFound } from "./local-model-scan";
import type { MacNotifications } from "./mac-notifications";
import type { SetupAction } from "./setup-action-types";
import type { SetupState } from "./setup-state";
import type { Status } from "./status";

export type Appearance = "system" | "light" | "dark";

/** What the main process sends the Settings and Set up this Mac windows. */
export interface PanelState {
	status: Status;
	setup: SetupState;
	summary: string;
	lastOutput: string;
	/** Why Get help copied the setup details instead of opening the form. */
	helpNote: string;
	busy: boolean;
	/** Undefined when the app runs unpackaged, where the switch is hidden. */
	openAtLogin?: boolean;
	newChatShortcut?: {
		keys: string;
		status: "active" | "off" | "unavailable";
	};
	/** Notify when a task on this Mac finishes, fails or needs an answer. */
	taskNotifications: boolean;
	taskNotificationMode: "all" | "attention" | "off";
	/** Whether the person let Tedix show Mac notifications. */
	macNotifications: MacNotifications;
	/** The banner in the main window asks about notifications now. */
	askingNotifications: boolean;
	/** A requested browser tab did not open, and the banner says so. */
	browserNotice?: { canOpenChat: boolean };
	app: {
		version: string;
		installAdvice?: string;
		/** The person paused the runners. */
		paused: boolean;
		/** Running on battery: macOS then sleeps when the lid closes, whatever Tedix asks. */
		onBattery: boolean;
		/** This app's supervisor process runs. */
		running: boolean;
		runnerState: "paused" | "starting" | "ready" | "retrying" | "attention";
		/** Why the runners are not running, when they are not. */
		problem?: string;
		/** A newer app is downloaded and ready to apply. */
		updateReady?: string;
		/** A newer command-line tool can be applied. */
		cliOffer?: string;
		/** How the last look for updates ended. */
		checked?: string;
		/** Why the last update did not finish. */
		updateFailure?: string;
		/** Why the latest update check failed. */
		updateCheckFailure?: string;
		/** When the last look for updates ended, in ms. */
		checkedAt?: number;
		/** What the update entry in the sidebar says now. */
		update: Pick<UpdateView, "kind" | "text">;
		appearance: Appearance;
		localWorkspace: boolean;
		/** The folder Tedix on this Mac works on, once one was chosen. */
		localFolder?: string;
		localClaude?: {
			connection: LocalClaudeConnection;
			working?: string;
			error?: string;
		};
		/** The AI model servers looked for on this Mac, for the on-this-Mac step. */
		localModels: LocalModelFound[];
	};
}

/**
 * `cli-back` puts the kept command-line tool back and restarts the
 * runners. `setup-window` opens the Set up this Mac window; `close-setup` closes it
 * and shows Tedix; `done-setup` only closes it.
 */
export type PanelAction =
	| "restart"
	| "cli-back"
	| "setup-window"
	| "close-setup"
	| "done-setup"
	| "pause"
	| "check-updates"
	| "apply-update"
	| "local-workspace"
	| "start-local-workspace"
	| "start-local-cloudflare"
	| "check-local-models"
	| "local-model"
	| "open-logs"
	| "open-routing"
	| "open-runners"
	| "close-settings"
	| "save-claude-plugin"
	| "get-help";
export type RunnerField = "enabled" | "machineName" | "machineWriteMode";
/** The pages the chat-app rows may open in the browser. */
export type PanelLink =
	| "chatgpt-app"
	| "chatgpt-plugins"
	| "install-chatgpt"
	| "install-claude"
	| "install-t3"
	| "install-opencode"
	| "claude-connectors"
	| "connect-claude"
	| "claude-app"
	| "t3-app"
	| "cursor-app"
	| "antigravity-app"
	| "devin-app"
	| "opencode-app"
	| "install-cursor"
	| "install-devin";

/** The only functions the app's own windows can call; the Tedix OS page gets none. */
export interface PanelApi {
	pickAccount(host: "codex" | "claude"): Promise<void>;
	state(): Promise<PanelState>;
	set(index: number, key: RunnerField, value: string | boolean): Promise<void>;
	action(name: PanelAction): Promise<void>;
	localClaude(connect: boolean): Promise<void>;
	/** One button of the setup checklist; `id` names the coding tool or step. */
	setup(action: SetupAction, id?: string): Promise<void>;
	copy(text: string): Promise<void>;
	open(link: PanelLink): Promise<void>;
	/** Shows a Work Item in the Tedix window. */
	openWork(itemId: string): Promise<void>;
	/** Shows any Tedix OS page in the main window and closes Settings. */
	openOs(path: string): Promise<void>;
	openAtLogin(on: boolean): Promise<void>;
	taskNotifications(on: boolean | "attention"): Promise<void>;
	/** Turn on makes macOS ask for permission; false is Not now. */
	macNotifications(on: boolean): Promise<void>;
	/** Closes the banner's browser tab notice; true also returns to the chat. */
	closeBrowserNotice(openChat: boolean): Promise<void>;
	/** Stops this Mac answering machine tool calls until called with false. */
	pauseMachineTools(paused: boolean): Promise<void>;
	browserPermissions(
		removeId?: string,
	): Promise<{ id: string; name: string; origin: string; covers: "actions" }[]>;
	/** Opens the app's sign-in window; reports nothing of what happens there. */
	openSignInImport(): Promise<void>;
	onState(listener: (state: PanelState) => void): void;
	/** Restarts one runner; the others and their tasks keep running. */
	restartRunner(index: number): Promise<void>;
	appearance(mode: Appearance): Promise<void>;
	/** The next three are for the update entry in the main window only. */
	applyUpdate(): Promise<void>;
	/** Tells the app how much room the entry needs right now. */
	updateSize(width: number, height: number): Promise<void>;
	onUpdate(listener: (view: UpdateView) => void): void;
	/** The next three are for the question window only. */
	onQuestion(listener: (view: QuestionView) => void): void;
	answerQuestion(response: number, checked: boolean): Promise<void>;
	/** Tells the app how tall the question is, so the window fits it. */
	questionSize(height: number): Promise<void>;
	/** For the New Chat launcher only. */
	newChat(text: string): Promise<NewChatOutcome | undefined>;
	openLocalChat(): Promise<void>;
	macVoiceLauncher(open?: boolean): Promise<boolean>;
	closeInputBar(): Promise<void>;
}

/**
 * What became of a New Chat from the menu bar. Only `sent` and `filled`
 * put the text in Tedix; any other outcome leaves it with the launcher.
 */
export type NewChatOutcome =
	| "sent"
	| "filled"
	| "sign-in"
	| "no message field"
	| "page error"
	| "no window";

/**
 * What the update entry at the bottom left of the main window shows.
 * `ready`: something can be applied; a click applies it at once, never
 * anything by itself. `working`: `text` says what it is doing, such as
 * downloading. `failed`: a click tries again; Settings › About says why it
 * failed. `done`: a one-time "Updated to …" line after the restart that
 * fades out by itself. `reminder`: this version is old and the app does not
 * look for updates by itself; a click looks.
 */
export interface UpdateView {
	kind: "hidden" | "ready" | "working" | "failed" | "done" | "reminder";
	text: string;
	/** What a screen reader says for the button; longer than `text`. */
	label: string;
	/**
	 * `sidebar`: across the Tedix OS sidebar, above the account row. `rail`:
	 * an icon in the collapsed sidebar. `corner`: the bottom-left corner of a
	 * page without a sidebar.
	 */
	place: "sidebar" | "rail" | "corner";
	/** The Tedix OS page behind the entry is dark. */
	dark: boolean;
}

/** What the question window asks: a native dialog's message box options. */
export interface QuestionView {
	message: string;
	/** Paragraphs separated by a blank line. */
	detail: string;
	buttons: string[];
	defaultId: number;
	/** The answer when the window is closed or Escape is pressed. */
	cancelId: number;
	checkboxLabel?: string;
	checkboxChecked?: boolean;
}
