import type { CliState } from "./cli";
import type { LocalClaudeConnection } from "./local-agent";
import type { SetupAction, SetupState } from "./setup";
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
	/** Notify when a task on this Mac finishes, fails or needs an answer. */
	taskNotifications: boolean;
	app: {
		version: string;
		/** The person paused the runners. */
		paused: boolean;
		/** Running on battery: macOS then sleeps when the lid closes, whatever Tedix asks. */
		onBattery: boolean;
		/** This app's supervisor process runs. */
		running: boolean;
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
		/** When the last look for updates ended, in ms. */
		checkedAt?: number;
		/** What the update entry in the sidebar says now. */
		update: Pick<UpdateView, "kind" | "text">;
		appearance: Appearance;
		localWorkspace: boolean;
		localClaude?: {
			connection: LocalClaudeConnection;
			working?: string;
			error?: string;
		};
		/** The AI model servers looked for on this Mac, for the on-this-Mac step. */
		localModels: { label: string; port: number; models: number }[];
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
	| "install-thread-host"
	| "install-opencode"
	| "claude-connectors"
	| "connect-claude"
	| "claude-app"
	| "thread-host-app"
	| "cursor-app"
	| "antigravity-app"
	| "devin-app"
	| "opencode-app"
	| "install-claude-code"
	| "install-codex";

/** The only functions the app's own windows can call; the Tedix OS page gets none. */
export interface PanelApi {
	pickAccount(host: "codex" | "claude"): Promise<void>;
	state(): Promise<PanelState>;
	set(
		index: number,
		key: RunnerField,
		value: string | boolean | undefined,
	): Promise<void>;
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
	taskNotifications(on: boolean): Promise<void>;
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
	newChat(text: string): Promise<void>;
	openLocalChat(): Promise<void>;
	closeInputBar(): Promise<void>;
}

/**
 * What the update entry at the bottom left of the main window shows.
 * `ready`: something can be applied; a click applies it at once, never
 * anything by itself. `working`: `text` says what it is doing, such as
 * downloading. `failed`: a click tries again; Settings › About says why it
 * failed. `done`: a one-time "Updated to …" line after the restart that
 * fades out by itself.
 */
export interface UpdateView {
	kind: "hidden" | "ready" | "working" | "failed" | "done";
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

/**
 * The line both windows show about the command-line tool: what the app is
 * doing now, or how the last look, update or go back ended and how long ago.
 */
export function cliUpdateLine(cli: CliState, now = Date.now()): string {
	if (cli.updating) return cli.updating;
	if (!cli.update) return "";
	const minutes = Math.floor((now - cli.update.at) / 60_000);
	const ago =
		minutes < 2
			? "a moment ago"
			: minutes < 90
				? `${minutes} minutes ago`
				: `${Math.round(minutes / 60)} hours ago`;
	return `${cli.update.text} (${ago})`;
}
