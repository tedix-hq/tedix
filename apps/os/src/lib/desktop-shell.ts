/**
 * The bridge the Tedix desktop app exposes to its own windows as
 * `window.tedixShell`. It exists only in app-owned views — the settings
 * overlay and the bundled setup pages — never in the browser, so anything
 * gated on `desktopShell()` is local-Mac-only by construction.
 *
 * The shapes mirror `apps/desktop/src/{api,status,setup,cli}.ts`; the state
 * crosses IPC as plain JSON.
 */

import type { RunnerPlanUsage } from "@tedix/api-contract/schemas/runner-plan-usage";

export type Appearance = "system" | "light" | "dark";

export interface CliState {
	kind: "included" | "separate" | "own" | "missing";
	version: string;
	canRestore: boolean;
	problem?: string;
	offer?: string;
	other?: string;
	update?: { ok: boolean; text: string; at: number; down?: boolean };
	updating?: string;
	access?: string;
}

export type Connection = "signed-in" | "signed-out" | "unknown";

export interface AgentGrant {
	status?: string;
	providerStatus?: string;
	expiresAt?: string;
	lastSuccessfulCallAt?: string;
	clientName?: string;
	clientId?: string;
}

export interface ToolRow {
	id: string;
	name: string;
	executor: string;
	found: "found" | "no-command" | "absent";
	tedix: "added" | "missing" | "unknown" | "unsupported" | "checking";
	version: string;
	enabled: boolean;
	connection: Connection | "checking";
	account: Connection;
	tedixAccount?: string;
	grant?: AgentGrant;
	grantUnavailable?: boolean;
	duplicateConnection?: boolean;
	desktop: boolean;
	bothInstalled: boolean;
	readVerified: boolean;
	hookTrust: "trusted" | "untrusted" | "unknown" | "none";
	publishedPlugin?: boolean;
	canAdd: boolean;
	canSignIn: boolean;
	canSignInAccount: boolean;
	note: string;
	detail?: string;
}

export interface AppSignIn {
	state: "in" | "out" | "unknown";
	name: string;
	email: string;
	waiting: boolean;
}

export interface StepRun {
	working?: string;
	error?: string;
	details?: string;
	done?: string;
	address?: string;
	approval?: boolean;
}

export interface Routing {
	rules: { kind: string; tools: string[] }[];
	file: string | null;
	changedAt?: string;
	limits?: Record<string, string>;
	usage?: Record<string, { text: string; near: boolean }>;
	clef?: { tool: string; strengths: string }[];
}

export interface SessionProject {
	id: string;
	name: string;
	updatedAt: string;
	on: Record<string, boolean>;
}

export type DesktopApp =
	| "chatgpt"
	| "claude"
	| "t3"
	| "cursor"
	| "antigravity"
	| "devin"
	| "opencode";

export type Reach =
	| "unchecked"
	| "checking"
	| "ok"
	| "signed-out"
	| "unavailable";

export interface RunEventAddress {
	event: string;
	address?: string;
	problem?: string;
}

export interface SetupState {
	cli: CliState;
	app: AppSignIn;
	signedIn: boolean;
	/**
	 * Chosen permissions the latest Tedix sign-in on this Mac went on without,
	 * one sentence per organization. Absent in Desktop versions that kept it on each step.
	 */
	signInLeftOut?: string;
	loginRecovery?: {
		workspace: string;
		state: "needs-sign-in" | "expiring";
		expiresAt?: string;
	};
	reach: Reach;
	reachDetail: string;
	organization: string;
	/** Absent in Desktop versions without organization selection. */
	organizationProfiles?: { id: string; name: string }[];
	/** This Mac's device link to the organization; absent until linked. */
	linkedMac?: { name: string; linkedAt: string; lastSeenAt?: string | null };
	tools: ToolRow[];
	t3Name?: string;
	/**
	 * Tools whose finished runs Tedix can follow, by tool id. `address` is what
	 * the tool itself reported. Absent in Desktop versions before run events.
	 */
	runEvents?: Record<string, RunEventAddress>;
	report: string;
	sessionProjects: SessionProject[];
	sessionsChosen: boolean;
	repo: string;
	steps: Record<string, StepRun>;
	open: boolean;
	desktopApps: Partial<Record<"t3", boolean>> &
		Record<Exclude<DesktopApp, "t3">, boolean>;
	chatGpt?: { status: string; lastCall?: number; checkedAt?: number };
	/**
	 * Tedix in Claude chat and Cowork: the Claude account's connector, as the
	 * last `claude mcp list` reported it. `absent`: the account has no Tedix
	 * connector. Absent in Desktop versions before this state.
	 */
	cowork?: { connection: Connection | "absent" | "checking" };
	appIcons: Partial<Record<DesktopApp, string>>;
	looking: boolean;
	routing?: Routing;
}

export interface RunnerRow {
	index: number;
	executor: string;
	organization: string;
	enabled: boolean;
	running: boolean;
	online?: boolean;
	planUsage?: RunnerPlanUsage;
	key?: string;
	version?: string;
	problem?: string;
	lastAdmissionAt?: number;
	startedAt?: number;
}

export type RunningTaskPhase =
	| "preparing"
	| "admitted"
	| "running"
	| "settling";

export interface RunningTask {
	itemId: string;
	title?: string;
	executor?: string;
	runnerKey?: string;
	phase?: RunningTaskPhase;
	startedAt?: number;
}

/** One call this Mac answered, from its local machine-tools audit. */
export interface MachineToolActivity {
	callId: string;
	tool: string;
	write: boolean;
	ok: boolean;
	startedAt: string;
	durationMs: number;
	error?: string;
	requestedBy?: { type: "user" | "tedi"; id: string };
}

export interface Status {
	cliFound: boolean;
	cliVersion: string;
	runners: RunnerRow[];
	runnerFileProblem?: string;
	servingIndex?: number;
	machineName: string;
	machineWrite: boolean;
	notes: string[];
	activeRuns: number;
	activeTasks: RunningTask[];
	machineToolsUp: boolean;
	machineToolsEvent: string;
	/** The next two are missing from apps without the machine activity list. */
	machineToolsPaused?: boolean;
	machineToolCalls?: MachineToolActivity[];
}

export interface PanelState {
	status: Status;
	setup: SetupState;
	summary: string;
	lastOutput: string;
	helpNote: string;
	busy: boolean;
	openAtLogin?: boolean;
	/** Missing from desktop builds that do not report their New Chat shortcut. */
	newChatShortcut?: {
		keys: string;
		status: "active" | "off" | "unavailable";
	};
	/** Missing from apps that cannot notify about tasks yet. */
	taskNotifications?: boolean;
	taskNotificationMode?: "all" | "attention" | "off";
	/** Not "on" until the person let Tedix show Mac notifications. */
	macNotifications?: "ask" | "on" | "later";
	app: {
		version: string;
		paused: boolean;
		onBattery: boolean;
		running: boolean;
		runnerState?: "paused" | "starting" | "ready" | "retrying" | "attention";
		problem?: string;
		updateReady?: string;
		cliOffer?: string;
		checked?: string;
		updateFailure?: string;
		updateCheckFailure?: string;
		checkedAt?: number;
		update: { kind: string; text: string };
		appearance: Appearance;
		localWorkspace: boolean;
	};
}

export type SetupAction =
	| "check"
	| "manage-cli"
	| "restore-cli"
	| "sign-in"
	| "add-organization"
	| "select-organization"
	| "app-sign-in"
	| "cancel"
	| "connect"
	| "verify"
	| "run-tasks"
	| "choose-folder"
	| "clear-folder"
	| "remove"
	| "replace-plugin"
	| "sessions-on"
	| "sessions-off"
	| "account-sign-in"
	| "open-sign-in"
	| "link-mac"
	| "follow-runs";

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
	| "local-model"
	| "open-logs"
	| "open-routing"
	| "open-runners"
	| "close-settings"
	| "save-claude-plugin"
	| "get-help";

export type RunnerField = "enabled" | "machineName" | "machineWriteMode";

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
	| "install-claude-code"
	| "install-codex"
	| "install-cursor"
	| "install-devin";

/** The subset of the app's panel API the settings pages call. */
/** A site a tedi may use in a tab the person shares with it. */
export type SavedBrowserSite = {
	id: string;
	name: string;
	origin: string;
	/** Missing from apps whose saved sites allow reading and scrolling only. */
	covers?: "actions";
};

export interface DesktopShellApi {
	pickAccount(host: "codex" | "claude"): Promise<void>;
	state(): Promise<PanelState>;
	set(
		index: number,
		key: RunnerField,
		value: string | boolean | undefined,
	): Promise<void>;
	action(name: PanelAction): Promise<void>;
	setup(action: SetupAction, id?: string): Promise<void>;
	copy(text: string): Promise<void>;
	open(link: PanelLink): Promise<void>;
	openWork(itemId: string): Promise<void>;
	/** Opens a Tedix OS page in the main window and closes this overlay. */
	openOs(path: string): Promise<void>;
	openAtLogin(on: boolean): Promise<void>;
	/** Missing from apps that cannot notify about tasks yet. */
	taskNotifications?(on: boolean | "attention"): Promise<void>;
	/** Turning them on makes macOS ask for permission. */
	macNotifications?(on: boolean): Promise<void>;
	/** Missing from apps that cannot pause machine tools yet. */
	pauseMachineTools?(paused: boolean): Promise<void>;
	browserPermissions?(removeId?: string): Promise<SavedBrowserSite[]>;
	/**
	 * Opens the app's own window for bringing sign-ins from another browser.
	 * The page learns nothing of it. Missing from apps without it.
	 */
	openSignInImport?(): Promise<void>;
	onState(listener: (state: PanelState) => void): void;
	restartRunner(index: number): Promise<void>;
	appearance(mode: Appearance): Promise<void>;
}

declare global {
	interface Window {
		tedixShell?: DesktopShellApi;
	}
}

/** The desktop bridge, or undefined in a plain browser. */
export function desktopShell(): DesktopShellApi | undefined {
	if (typeof window === "undefined") return undefined;
	return window.tedixShell;
}
