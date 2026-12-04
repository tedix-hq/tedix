import { formatDateTime } from "@/lib/time";
import { formatNumber, formatPercentPoints } from "@/lib/format";
/**
 * The desktop settings pages' view logic, ported from
 * `apps/desktop/src/{ui-parts,settings,this-mac-view,tool-connection}.ts`.
 * The DOM helpers became plain descriptors: a `PanelCommand` names one IPC
 * call the settings components run through `window.tedixShell`.
 */
import type {
	AgentGrant,
	Appearance,
	Connection,
	PanelAction,
	PanelLink,
	PanelState,
	RunnerField,
	RunnerRow,
	Routing,
	RunningTask,
	RunningTaskPhase,
	SessionProject,
	SetupAction,
	Status,
	StepRun,
	ToolRow,
} from "./desktop-shell";

export const EXECUTOR_NAMES: Record<string, string> = {
	codex: "Codex",
	"claude-code": "Claude Code",
	cursor: "Cursor",
	antigravity: "Antigravity",
	devin: "Devin",
	opencode: "OpenCode",
	"thread-host": "Thread host",
	"any-local": "Any agent",
};

/** The Mac app each coding tool comes with, for its icon and app links. */
export const TOOL_APPS: Record<
	string,
	| "chatgpt"
	| "claude"
	| "thread-host"
	| "cursor"
	| "antigravity"
	| "devin"
	| "opencode"
> = {
	codex: "chatgpt",
	claude: "claude",
	"thread-host": "thread-host",
	cursor: "cursor",
	antigravity: "antigravity",
	devin: "devin",
	opencode: "opencode",
};

export type PanelCommand =
	| { type: "setup"; action: SetupAction; id?: string }
	| { type: "panel"; name: PanelAction }
	| {
			type: "set";
			index: number;
			key: RunnerField;
			value: string | boolean | undefined;
	  }
	| { type: "open"; link: PanelLink }
	| { type: "openOs"; path: string }
	| { type: "pickAccount"; host: "codex" | "claude" }
	| { type: "copy"; text: string }
	| { type: "openWork"; itemId: string };

export interface PanelActionDesc {
	label: string;
	kind: "primary" | "plain" | "quiet" | "link";
	command?: PanelCommand;
	/** Shown with a spinner until the call settles. */
	pending?: string;
	/** Shown for a moment after the call succeeds. */
	done?: string;
	/** Tells apart buttons with the same words. */
	key?: string;
	disabled?: boolean;
	/** The row's own refresh covers this; it renders as an icon button. */
	recheck?: boolean;
}

export const agentToolName = (tool: Pick<ToolRow, "id" | "name">) =>
	tool.id === "codex"
		? "Codex"
		: tool.id === "claude"
			? "Claude Code"
			: tool.name;

export const namedAgentTool = (tool: ToolRow): ToolRow => {
	const name = agentToolName(tool);
	return name === tool.name ? tool : { ...tool, name };
};

export const orgName = (id: string) => id.replace(/^org_/, "");
export const person = ({ name, email }: { name: string; email: string }) =>
	name || email || "your account";

export const CLAUDE_PLUGIN_SUB =
	"Adds the Tedix connector to your Claude account, so chat and Cowork can use it.";
export const TEDIX_MCP_ADDRESS = "https://connect.mcp.tedix.dev/mcp";
export const CHATGPT_CHAT_SUB =
	"Check or sign in to Tedix in your ChatGPT workspace under Plugins → Tedix. To add a custom MCP server, use a workspace that allows it.";

/** The tool confirmed its connection to Tedix. */
export const connected = (tool: ToolRow) =>
	tool.found === "found" &&
	tool.tedix === "added" &&
	tool.enabled &&
	(tool.account === "signed-in" ||
		(tool.account === "unknown" &&
			(tool.id === "thread-host" ||
				tool.id === "cursor" ||
				tool.id === "antigravity" ||
				tool.id === "devin" ||
				tool.id === "opencode"))) &&
	tool.connection === "signed-in" &&
	tool.readVerified;

/** The tools on this Mac that Tedix can work with; absent ones are hidden. */
export const foundTools = (state: PanelState) =>
	state.setup.tools.filter(
		(tool) => tool.found !== "absent" && tool.tedix !== "unsupported",
	);

export const runnerFor = (state: PanelState, tool: ToolRow) =>
	state.status.runners.find(
		(runner) =>
			(!state.setup.organizationProfiles ||
				runner.organization === state.setup.organization) &&
			runner.executor === tool.executor,
	);

export function claudeWeeklyUsage(runner: RunnerRow): string | undefined {
	if (runner.executor !== "claude-code" || !runner.planUsage) return;
	const { plan, windows } = runner.planUsage;
	const weekly = windows.find(
		(window) =>
			window.durationMinutes === 7 * 24 * 60 ||
			(window.durationMinutes === undefined &&
				window.name.toLowerCase() === "weekly"),
	);
	if (weekly?.usedPercent === undefined) return;
	const name = /^(claude[ _-])?max$/i.test(plan ?? "")
		? "Claude Max"
		: "Claude";
	const used = formatNumber(weekly.usedPercent / 100, {
		style: "percent",
		maximumFractionDigits: 2,
	});
	return `${name} weekly usage · ${used} used`;
}

/** Runner entries for no known tool, such as one for any coding tool. */
export const otherRunners = (state: PanelState): RunnerRow[] =>
	state.status.runners.filter(
		(runner) =>
			(!state.setup.organizationProfiles ||
				runner.organization === state.setup.organization) &&
			!state.setup.tools.some((tool) => tool.executor === runner.executor),
	);

/** Only compare emails; an opaque ID cannot be compared to the app's email. */
export function tedixAccountSummary(
	account: string | undefined,
	appEmail: string,
): { text: string; mismatch: boolean } {
	if (!account) return { text: "Tedix account: not checked", mismatch: false };
	const email = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
	const mismatch =
		email.test(account) &&
		email.test(appEmail) &&
		account.toLowerCase() !== appEmail.toLowerCase();
	return {
		text: `Tedix account last checked: ${account}${mismatch ? " (different from this app)" : ""}`,
		mismatch,
	};
}

export type AgentGrantView = Pick<
	AgentGrant,
	"status" | "providerStatus" | "expiresAt" | "lastSuccessfulCallAt"
>;

export type ConnectionProblem = {
	text: string;
	action: "signin" | "account" | "remove" | "check";
};
export function agentConnectionProblem(input: {
	connection: Connection | "checking";
	mismatch: boolean;
	duplicate?: boolean;
	grant?: AgentGrantView;
	grantUnavailable?: boolean;
	now: number;
}): ConnectionProblem | undefined {
	if (input.mismatch)
		return {
			text: "This agent is signed in to a different Tedix account.",
			action: "account",
		};
	if (input.duplicate)
		return {
			text: "Two Tedix connections: the Claude connector can replace the plugin. Check connection uses the plugin. Remove the extra Tedix connector in Claude to use the plugin in your chats too.",
			action: "remove",
		};
	const grant = input.grant;
	const expiry = grant?.expiresAt ? Date.parse(grant.expiresAt) : NaN;
	if (
		input.connection === "signed-out" ||
		grant?.status === "revoked" ||
		grant?.providerStatus === "missing" ||
		expiry <= input.now
	)
		return {
			text: "Your Tedix sign-in has ended. Sign in again before running tasks.",
			action: "signin",
		};
	if (expiry <= input.now + 10 * 60_000)
		return {
			text: "Your Tedix sign-in ends within 10 minutes.",
			action: "signin",
		};
	if (
		input.grantUnavailable ||
		grant?.providerStatus === "unavailable" ||
		grant?.providerStatus === "not_checked"
	)
		return {
			text: "Tedix couldn’t check this sign-in.",
			action: "check",
		};
	return undefined;
}

const APP_LINK_FOR_TOOL: Record<string, PanelLink> = {
	claude: "claude-app",
	chatgpt: "chatgpt-app",
	"thread-host": "thread-host-app",
	cursor: "cursor-app",
	antigravity: "antigravity-app",
	devin: "devin-app",
	opencode: "opencode-app",
};

function openAgentApp(
	state: PanelState,
	tool: ToolRow,
): PanelActionDesc | undefined {
	const app = tool.id === "codex" ? "chatgpt" : tool.id;
	const link = APP_LINK_FOR_TOOL[app];
	if (
		!link ||
		!state.setup.desktopApps[app as keyof typeof state.setup.desktopApps]
	)
		return;
	if (tool.found === "found" && !tool.desktop) return;
	const allowChatGPT =
		app === "chatgpt" &&
		tool.readVerified &&
		(tool.hookTrust === "untrusted" || tool.hookTrust === "unknown");
	const appName =
		app === "chatgpt" ? "ChatGPT" : app === "claude" ? "Claude" : tool.name;
	return {
		label: allowChatGPT ? "Allow Tedix in ChatGPT" : `Open ${appName}`,
		kind: "quiet",
		command: { type: "open", link },
		key: `${tool.id}:open-app`,
	};
}

export const checkAgainDesc = (label = "Check again"): PanelActionDesc => ({
	label,
	kind: "quiet",
	recheck: true,
	command: { type: "setup", action: "check" },
	pending: "Checking…",
	key: "check",
});

/**
 * What the Claude (Cowork) row says and offers now: Connect opens Claude's
 * own add-connector dialog with Tedix filled in, and the row says Connected
 * once the account's connector checks in. `fallback` keeps the plugin file
 * offer under the row for Claude setups that cannot add a custom connector.
 */
export function claudeCoworkView(state: PanelState): {
	sub: string;
	connected: boolean;
	checking: boolean;
	action?: PanelActionDesc;
	fallback: boolean;
} {
	if (state.setup.cowork === undefined)
		// Older Desktop builds report no cowork state and cannot open the
		// "connect-claude" add-connector dialog link; the connectors page is
		// the only Claude link they know.
		return {
			sub: "Check or sign in to Tedix in Claude under Customize → Connectors → Tedix.",
			connected: false,
			checking: false,
			action: {
				label: "Open Connectors",
				kind: "plain",
				command: { type: "open", link: "claude-connectors" },
				key: "cowork:connectors",
			},
			fallback: true,
		};
	const connection = state.setup.cowork.connection;
	if (connection === "signed-in")
		return {
			sub: "Tedix works in Claude chat and Cowork.",
			connected: true,
			checking: false,
			fallback: false,
		};
	if (connection === "checking")
		return {
			sub: "Checking…",
			connected: false,
			checking: true,
			fallback: false,
		};
	const added = connection === "signed-out";
	return {
		sub: added
			? "Tedix is added to Claude. Connect it under Customize → Connectors → Tedix."
			: connection === "unknown"
				? "Connect, then open the Code tab in Claude once so Tedix can check the connection."
				: CLAUDE_PLUGIN_SUB,
		connected: false,
		checking: false,
		action: added
			? {
					label: "Open Connectors",
					kind: "plain",
					command: { type: "open", link: "claude-connectors" },
					key: "cowork:connectors",
				}
			: {
					label: "Connect Claude",
					kind: "plain",
					command: { type: "open", link: "connect-claude" },
					key: "cowork:connect",
				},
		fallback: !added,
	};
}

/** What one coding tool row says and offers now. */
export interface ToolView {
	sub: string;
	tone?: "good" | "warn" | "bad";
	/** The one next step, as a button. */
	action?: PanelActionDesc;
	/** Connection verified, with a running runner when showing tasks. */
	ready: boolean;
	working?: string;
	error?: string;
	/** What the failed step printed, behind a "Details" link. */
	details?: string;
	retry?: PanelCommand;
	cancel?: PanelCommand;
}

export function toolView(
	state: PanelState,
	tool: ToolRow,
	view: "connection" | "tasks" = "tasks",
): ToolView {
	const steps = state.setup.steps;
	const runner = view === "tasks" ? runnerFor(state, tool) : undefined;
	const reviewInChatGPT =
		tool.id === "codex" &&
		tool.desktop &&
		(tool.hookTrust === "untrusted" || tool.hookTrust === "unknown");
	const keys = (["account", "connect", "verify"] as const).map(
		(kind) => [kind, steps[`${kind}:${tool.id}`]] as const,
	);
	const running = view === "tasks" ? steps[`run:${tool.executor}`] : undefined;
	const openStep = (key: string, approval?: boolean): PanelActionDesc => ({
		label: approval ? "Open approval" : "Open sign-in again",
		kind: "plain",
		command: { type: "setup", action: "open-sign-in", id: key },
		key: `${tool.id}:open-sign-in`,
	});
	const busy =
		(running?.working ? (["run", running] as const) : undefined) ??
		keys.find(([, ran]) => ran?.working);
	if (busy) {
		const [kind, ran] = busy;
		const key = `${kind}:${kind === "run" ? tool.executor : tool.id}`;
		const browser =
			(kind === "account" || kind === "connect" || kind === "run") &&
			(ran as StepRun).address?.startsWith("https://");
		return {
			sub: "",
			ready: false,
			working:
				kind === "account"
					? "Finish signing in in your browser…"
					: (ran as StepRun).working,
			action: browser ? openStep(key, ran?.approval) : undefined,
			cancel:
				kind !== "run" || browser
					? { type: "setup", action: "cancel", id: key }
					: undefined,
		};
	}
	const failed =
		(running?.error ? (["run", running] as const) : undefined) ??
		keys.find(([, ran]) => ran?.error);
	const again: Record<string, SetupAction> = {
		account: "account-sign-in",
		connect: "connect",
		verify: "verify",
		run: "run-tasks",
	};
	const base = failed
		? {
				error: (failed[1] as StepRun).error,
				details: (failed[1] as StepRun).details,
				retry: {
					type: "setup",
					action:
						failed[0] === "verify" && tool.connection === "signed-out"
							? "connect"
							: again[failed[0]]!,
					id: tool.id,
				} as PanelCommand,
			}
		: {};
	const plain = (
		label: string,
		action: SetupAction,
		pending: string,
	): PanelActionDesc => ({
		label,
		kind: "plain",
		command: { type: "setup", action, id: tool.id },
		pending,
		key: `${tool.id}:${action}`,
	});

	if (tool.found === "no-command")
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: tool.note,
			action: openAgentApp(state, tool),
		};
	if (tool.tedix === "checking")
		return { ...base, ready: false, sub: "Checking…" };
	if (tool.account === "signed-out") {
		// Connect carries the app's own sign-in first, then Tedix sign-in and
		// verification, so one click is enough unless the app is already
		// connected or this tool cannot sign in to Tedix from here.
		const linked =
			tool.tedix === "added" &&
			tool.enabled &&
			tool.connection === "signed-in" &&
			tool.readVerified;
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: `Sign in to your ${tool.name} account first.`,
			action: tool.canSignInAccount
				? tool.canSignIn && !linked
					? plain("Connect", "account-sign-in", "Connecting…")
					: plain(`Sign in to ${tool.name}`, "account-sign-in", "Signing in…")
				: undefined,
		};
	}
	if (tool.tedix === "missing")
		return {
			...base,
			ready: false,
			sub: tool.canSignIn
				? tool.id === "codex" || tool.id === "claude"
					? "Install the Tedix plugin with hooks."
					: ""
				: tool.note,
			action:
				tool.canAdd && tool.canSignIn
					? plain("Connect", "connect", "Connecting…")
					: undefined,
		};
	if (tool.tedix === "unknown")
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: `Tedix couldn’t check ${tool.name}.`,
			action: checkAgainDesc("Try again"),
		};
	if (!tool.enabled)
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: `Tedix is turned off in ${tool.name}`,
			action: checkAgainDesc(),
		};
	const problem = agentConnectionProblem({
		connection: tool.connection,
		duplicate: tool.duplicateConnection,
		grant: tool.grant,
		grantUnavailable: tool.grantUnavailable,
		mismatch: tedixAccountSummary(
			tool.tedixAccount,
			state.setup.app.state === "in" ? state.setup.app.email : "",
		).mismatch,
		now: Date.now(),
	});
	if (problem)
		return {
			...base,
			ready: false,
			tone: "warn",
			sub:
				problem.action === "signin" && !tool.canSignIn && tool.note
					? tool.note
					: problem.text,
			action:
				problem.action === "remove"
					? {
							label: "Remove",
							kind: "plain",
							command: { type: "open", link: "claude-connectors" },
							key: `${tool.id}:remove-connector`,
						}
					: problem.action === "check"
						? checkAgainDesc("Try again")
						: tool.canSignIn
							? plain(
									problem.action === "account"
										? "Sign in as you"
										: tool.connection === "signed-out"
											? "Sign in"
											: "Sign in again",
									"connect",
									"Signing in…",
								)
							: openAgentApp(state, tool),
		};
	const needsConnection =
		tool.connection === "signed-out" ||
		(tool.connection === "unknown" &&
			(tool.id === "claude" || tool.id === "codex"));
	if (needsConnection && tool.canSignIn)
		return {
			...base,
			ready: false,
			sub: tool.note,
			action: plain("Sign in", "connect", "Signing in…"),
		};
	if (!connected(tool))
		return {
			...base,
			ready: false,
			sub:
				tool.connection === "signed-out"
					? tool.note
					: "Check that Tedix works in this app.",
			action:
				tool.connection !== "signed-out"
					? plain("Check connection", "verify", "Checking…")
					: undefined,
		};
	if (running?.error)
		return {
			...base,
			ready: false,
			sub: "",
			action:
				running.approval && running.address?.startsWith("https://")
					? openStep(`run:${tool.executor}`, true)
					: undefined,
		};
	// A plugin without hooks has nothing to allow: offer the app's own copy.
	if (
		tool.id === "codex" &&
		tool.desktop &&
		tool.hookTrust === "none" &&
		tool.publishedPlugin
	)
		return {
			...base,
			ready: view === "connection",
			tone: view === "tasks" && runner?.enabled ? "warn" : undefined,
			sub: "Tedix in ChatGPT has no hooks, so it cannot add your team's instructions or task context to your chats. Choose Add hooks to use the Tedix plugin from this app instead; you stay signed in.",
			action: plain("Add hooks", "replace-plugin", "Adding hooks…"),
		};
	if (view === "connection")
		return {
			ready: true,
			sub: reviewInChatGPT
				? "In ChatGPT, open Settings → Hooks and allow Tedix. This lets Tedix add your team's instructions when a chat starts and add related task context to your messages, and, if Show my sessions in Tedix is on, save a summary of each session."
				: "",
		};
	if (
		runner?.enabled &&
		tool.id === "codex" &&
		(tool.hookTrust === "untrusted" || tool.hookTrust === "unknown")
	)
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: reviewInChatGPT
				? "In ChatGPT, open Settings → Hooks and allow Tedix. This lets Tedix add your team's instructions when a chat starts and add related task context to your messages, and, if Show my sessions in Tedix is on, save a summary of each session."
				: "Before ChatGPT runs tasks, open ChatGPT and allow the Tedix hooks in Settings → Hooks. They let Tedix add your team's instructions and task context to the chat.",
			action: reviewInChatGPT
				? openAgentApp(state, tool)
				: state.setup.desktopApps.chatgpt
					? {
							label: "Open ChatGPT",
							kind: "quiet",
							command: { type: "open", link: "chatgpt-app" },
							key: `${tool.id}:open-chatgpt`,
						}
					: undefined,
		};
	if (!runner?.enabled) return { ...base, ready: false, sub: "Connected" };
	if (!runner.running)
		return {
			...base,
			ready: false,
			tone: runner.problem ? "warn" : undefined,
			sub: state.app.paused
				? "Paused"
				: runner.problem
					? "Not running"
					: "Starting…",
		};
	if (state.setup.organizationProfiles && runner.online !== true)
		return {
			...base,
			ready: false,
			sub: `Waiting for ${state.setup.organizationProfiles.find((org) => org.id === runner.organization)?.name ?? orgName(runner.organization)} to see the ${tool.name} runner online…`,
		};
	return { ...base, ready: true, sub: "Running tasks" };
}

/**
 * Check this Mac: the first thing on this Mac to fix, in one plain sentence,
 * and the button that fixes it.
 */
export function nextFix(
	state: PanelState,
): { text: string; fix?: PanelActionDesc } | undefined {
	const { setup } = state;
	const step = (key: string) => setup.steps[key]?.error;
	if (setup.cli.kind === "missing")
		return {
			text: "Tedix could not set up its command-line tool. Quit and open Tedix again; if this stays, install the app again.",
		};
	if (setup.app.state === "out")
		return {
			text: "Sign in to Tedix.",
			fix: {
				label: "Sign in",
				kind: "plain",
				command: { type: "setup", action: "app-sign-in" },
				pending: "Signing in…",
				key: "app-sign-in",
			},
		};
	if (!setup.signedIn && state.status.runners.some((runner) => runner.enabled))
		return {
			text: "This Mac's Tedix sign-in ended, so tasks wait. Sign in again.",
			fix: {
				label: "Sign in again",
				kind: "plain",
				command: { type: "setup", action: "sign-in" },
				pending: "Signing in…",
				key: "sign-in",
			},
		};
	if (setup.reach === "unavailable")
		return {
			text: "Tedix could not be reached. Check your connection, then check again.",
			fix: checkAgainDesc(),
		};
	for (const tool of foundTools(state)) {
		const named = namedAgentTool(tool);
		const view = toolView(state, named);
		if (view.working) continue;
		if (view.error)
			return {
				text: `${named.name}: ${view.error}`,
				fix: view.retry
					? {
							label: "Try again",
							kind: "plain",
							command: view.retry,
							key: `${named.id}:retry`,
						}
					: view.action,
			};
		if (view.tone === "warn" || view.tone === "bad")
			return {
				text: view.sub.includes(named.name)
					? view.sub
					: `${named.name}: ${view.sub}`,
				fix: view.action,
			};
	}
	const sessions = Object.keys(setup.steps).find(
		(key) => key.startsWith("sessions") && step(key),
	);
	if (sessions)
		return {
			text: `Session reporting: ${step(sessions)}`,
			fix: checkAgainDesc("Try again"),
		};
	if (
		!state.app.paused &&
		(Boolean(state.app.problem) ||
			state.status.runners.some(
				(runner) => runner.enabled && !runner.running && runner.problem,
			))
	)
		return {
			text: "Tasks are not running on this Mac.",
			fix: {
				label: "Restart",
				kind: "plain",
				command: { type: "panel", name: "restart" },
				pending: "Restarting…",
				key: "runners",
			},
		};
	if (step("folder"))
		return {
			text: step("folder")!,
			fix: {
				label: "Choose folder",
				kind: "plain",
				command: { type: "setup", action: "choose-folder" },
				pending: "Choosing…",
			},
		};
	return undefined;
}

/** Switches a tool's tasks on or off; only that tool's runner changes. */
export function tasksToggleCommand(
	state: PanelState,
	tool: ToolRow,
	on: boolean,
): PanelCommand | undefined {
	const runner = runnerFor(state, tool);
	if (on && !state.setup.signedIn)
		return { type: "setup", action: "run-tasks", id: tool.id };
	if (runner)
		return { type: "set", index: runner.index, key: "enabled", value: on };
	if (on) return { type: "setup", action: "run-tasks", id: tool.id };
	return undefined;
}

const DAY = 24 * 60 * 60_000;
export function ago(iso: string): string {
	const at = Date.parse(iso);
	if (!Number.isFinite(at)) return "";
	const days = Math.floor((Date.now() - at) / DAY);
	if (days < 1) return "Today";
	if (days === 1) return "Yesterday";
	if (days < 30) return `${days} days ago`;
	const months = Math.round(days / 30);
	return months < 12
		? `${months} month${months === 1 ? "" : "s"} ago`
		: `${Math.round(months / 12)} year${months < 18 ? "" : "s"} ago`;
}

/** The coding tools on this Mac whose sessions can show, by executor id. */
export const sessionTools = (state: PanelState) =>
	state.setup.tools
		.filter((tool) => tool.found !== "absent")
		.map((tool) => tool.executor);

const PHASE_LABELS: Record<RunningTaskPhase, string> = {
	preparing: "Preparing",
	admitted: "Starting",
	running: "Running",
	settling: "Finishing",
};

export function taskPhaseLabel(
	phase: RunningTaskPhase | undefined,
): string | undefined {
	return phase ? PHASE_LABELS[phase] : undefined;
}

/** Compact elapsed duration for a running task or idle runner. */
export function formatDuration(elapsedMs: number): string {
	const safeMs = Number.isFinite(elapsedMs) ? Math.max(0, elapsedMs) : 0;
	const minutes = Math.floor(safeMs / 60_000);
	if (minutes < 1) return "< 1 min";
	if (minutes < 60) return `${minutes} min`;
	const hours = Math.floor(minutes / 60);
	const remMinutes = minutes % 60;
	return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

/** Subtitle line for a running task in This Mac settings. */
export function runningTaskSummary(
	task: RunningTask,
	executorNames: Record<string, string>,
	now = Date.now(),
): string {
	const agent = task.executor
		? (executorNames[task.executor] ?? task.executor)
		: undefined;
	const phase = taskPhaseLabel(task.phase);
	const duration =
		task.startedAt !== undefined
			? formatDuration(now - task.startedAt)
			: undefined;
	return [agent, phase, duration].filter(Boolean).join(" · ");
}

const MAX_PROBLEM_LENGTH = 140;
/** Keeps a runner problem readable on one compact line. */
export function summarizeRunnerProblem(problem: string): string {
	const compact = problem.replace(/\s+/g, " ").trim();
	if (compact.length <= MAX_PROBLEM_LENGTH) return compact;
	return `${compact.slice(0, MAX_PROBLEM_LENGTH - 1).trimEnd()}…`;
}

export const RUNNER_INACTIVE_AFTER_MS = 45 * 60_000;

export interface RunnerAttentionRow {
	title: string;
	sub: string;
	tone: "warn";
	words: string;
}

function runnerHasActiveTask(
	runner: RunnerRow,
	activeTasks: readonly RunningTask[],
): boolean {
	return activeTasks.some((task) =>
		task.runnerKey && runner.key
			? task.runnerKey === runner.key
			: task.executor === runner.executor,
	);
}

/**
 * One line per enabled runner on this Mac that currently has a problem or has
 * not picked up a task for a while. Healthy, active runners produce no row.
 */
export function runnerAttentionRows(
	status: Pick<Status, "runners" | "activeTasks">,
	paused: boolean,
	executorNames: Record<string, string>,
	now = Date.now(),
): RunnerAttentionRow[] {
	const rows: RunnerAttentionRow[] = [];
	for (const runner of status.runners) {
		if (!runner.enabled) continue;
		const title = executorNames[runner.executor] ?? runner.executor;
		const problem = runner.problem?.trim();
		if (problem) {
			rows.push({
				title,
				sub: summarizeRunnerProblem(problem),
				tone: "warn",
				words: `runner problem ${runner.executor} ${title}`,
			});
			continue;
		}
		if (paused || !runner.running) continue;
		if (runnerHasActiveTask(runner, status.activeTasks)) continue;
		const reference = runner.lastAdmissionAt ?? runner.startedAt;
		if (reference === undefined) continue;
		const elapsed = now - reference;
		if (elapsed >= RUNNER_INACTIVE_AFTER_MS) {
			rows.push({
				title,
				sub: `No task picked up in ${formatDuration(elapsed)}`,
				tone: "warn",
				words: `runner idle inactive ${runner.executor} ${title}`,
			});
		}
	}
	return rows;
}

/** "just now", "5 min ago", "at 14:02": when the last look for updates ended. */
export function whenChecked(at: number | undefined): string {
	if (!at) return "";
	const minutes = Math.floor((Date.now() - at) / 60_000);
	if (minutes < 1) return "checked just now";
	if (minutes < 60) return `checked ${minutes} min ago`;
	return `checked at ${formatDateTime(new Date(at), {
		hour: "2-digit",
		minute: "2-digit",
	})}`;
}

export interface VersionItem {
	title: string;
	sub: string;
	working?: string;
	tone?: "good" | "warn" | "bad";
	controls: PanelActionDesc[];
}

/**
 * The version row says what the sidebar entry says: checking, downloading
 * with its percent, ready, failed with Try again, or up to date and when.
 */
export function versionItem(now: PanelState): VersionItem {
	const { cli } = now.setup;
	const { update } = now.app;
	const failedCli = cli.update?.ok === false && !cli.updating;
	const working = cli.updating
		? "Updating…"
		: update.kind === "working"
			? update.text
			: "";
	const ready = now.app.updateReady || now.app.cliOffer;
	const apply = (
		label: string,
		kind: "primary" | "plain",
	): PanelActionDesc => ({
		label,
		kind,
		command: { type: "panel", name: "apply-update" },
		pending: "Updating…",
		key: "apply-update",
	});
	const check = (label: string): PanelActionDesc => ({
		label,
		kind: "plain",
		command: { type: "panel", name: "check-updates" },
		pending: "Checking…",
		key: "check-updates",
	});
	const sub = working
		? working
		: update.kind === "failed"
			? (now.app.updateFailure ?? "The update did not finish.")
			: update.kind === "done"
				? update.text
				: ready
					? `Update ready${now.app.updateReady ? ` · ${now.app.updateReady}` : ""}`
					: now.app.checked && now.app.checked !== "Up to date"
						? now.app.checked
						: ["Up to date", whenChecked(now.app.checkedAt)]
								.filter(Boolean)
								.join(" · ");
	return {
		title: `Tedix ${now.app.version}`,
		sub,
		working: working || undefined,
		tone:
			update.kind === "failed"
				? "bad"
				: !working &&
					  !ready &&
					  now.app.checked &&
					  now.app.checked !== "Up to date"
					? "warn"
					: update.kind === "done"
						? "good"
						: undefined,
		controls: [
			working
				? {
						label: working.replace(/ \d+%$/, "").replace(/ for updates…$/, "…"),
						kind: "plain",
						disabled: true,
						key: "update-working",
					}
				: update.kind === "failed"
					? apply("Try again", "plain")
					: ready
						? apply(
								now.app.updateReady ? "Restart to update" : "Update",
								"primary",
							)
						: check("Check for updates"),
			failedCli &&
				cli.other && {
					label: "Go back",
					kind: "quiet",
					command: { type: "panel", name: "cli-back" },
					pending: "Going back…",
					disabled: now.busy,
				},
		].filter((control): control is PanelActionDesc => Boolean(control)),
	};
}

export interface CheckItem {
	title: string;
	tone?: "warn";
	controls: PanelActionDesc[];
	details: string;
}

/**
 * Check this Mac: runs every setup check again and says the first thing to
 * fix in one sentence, with the button that fixes it.
 */
export function checkItem(now: PanelState): CheckItem {
	const { cli } = now.setup;
	const next = nextFix(now);
	const details = [
		`Tedix ${now.app.version}`,
		now.app.updateFailure,
		`Command-line tool ${cli.version || "not found"} (${cli.kind})`,
		now.summary,
		cli.update?.text,
		next?.text,
		now.setup.reachDetail,
	]
		.filter(Boolean)
		.join("\n");
	return {
		title: now.setup.looking
			? "Checking this Mac…"
			: (next?.text ?? "Everything on this Mac works"),
		tone: next && !now.setup.looking ? "warn" : undefined,
		controls: [
			!now.setup.looking && next?.fix,
			// A fix that is itself a check makes a second check button needless.
			!next?.fix?.recheck && checkAgainDesc("Check this Mac"),
			next && {
				label: "Copy details",
				kind: "quiet",
				command: { type: "copy", text: details },
				done: "Copied",
			},
		].filter((control): control is PanelActionDesc => Boolean(control)),
		details,
	};
}

const tasksStopped = (now: PanelState) =>
	!now.app.paused &&
	(Boolean(now.app.problem) ||
		now.status.runners.some(
			(runner) => runner.enabled && !runner.running && runner.problem,
		));
export const tasksStarting = (now: PanelState) =>
	!now.app.paused &&
	!tasksStopped(now) &&
	now.status.runners.some((runner) => runner.enabled && !runner.running);
export { tasksStopped };

/** The tool's own usage report, cut to what a person can act on. */
export function plainUsage(text: string, toolName: string): string {
	const prefix = new RegExp(`^${toolName.replace(/[^\w]/g, "\\$&")}\\s+`, "i");
	const windows = [
		...text.matchAll(
			/([A-Za-z0-9][\w -]*?): (\d+)% used(?: \([^)]*\))?(?:, resets ([A-Z][a-z]{2} \d{1,2}))?/g,
		),
	].map(([, name = "", used, reset]) => {
		const period = name.trim().replace(prefix, "").toLowerCase();
		const label = /^\d+h$/.test(period)
			? `${period.slice(0, -1)}-hour`
			: period;
		return `${formatPercentPoints(Number(used))} of ${label} limit used${reset ? ` · resets ${reset}` : ""}`;
	});
	return windows.slice(0, 2).join(" · ");
}

export interface SetupDetailsItem {
	title: string;
	sub: string;
	controls: PanelActionDesc[];
}

/** What setup found on this Mac, to send when an agent will not connect. */
export function setupDetails(now: PanelState): SetupDetailsItem {
	return {
		title: "Get help",
		sub:
			now.helpNote ||
			"If an agent will not connect, send Tedix support what Tedix found on this Mac. You see it and approve it before it is sent.",
		controls: [
			{
				label: "Get help",
				kind: "plain",
				command: { type: "panel", name: "get-help" },
				pending: "Opening…",
				key: "get-help",
			},
			{
				label: "Copy details",
				kind: "quiet",
				command: { type: "copy", text: now.setup.report },
				done: "Copied",
			},
		],
	};
}

const toolNames = (tools: string[]) =>
	tools.map((tool) => EXECUTOR_NAMES[tool] ?? tool).join(", then ");

export interface RoutingItem {
	title: string;
	sub?: string;
	plain?: boolean;
	action?: PanelActionDesc;
}

/** Which tool takes which tasks, in plain words. */
export function routingItems(routing: Routing): RoutingItem[] {
	const same = routing.rules.every(
		(rule) => toolNames(rule.tools) === toolNames(routing.rules[0]!.tools),
	);
	const changed = routing.changedAt
		? formatDateTime(new Date(routing.changedAt), {
				day: "numeric",
				month: "short",
			})
		: "";
	const clef = routing.clef;
	const items: RoutingItem[] = [
		...(clef
			? [
					{
						title:
							"Tedix picks the best agent for each task. If it cannot, these rules decide.",
						plain: true,
					},
				]
			: []),
		{
			title: same
				? `${clef ? "Otherwise every" : "Right now every"} task goes to ${toolNames(routing.rules[0]!.tools)}.`
				: clef
					? "Otherwise each kind of task goes to its own agent."
					: "Each kind of task goes to its own agent.",
			plain: true,
			sub: routing.file
				? `Set on this Mac${changed ? ` on ${changed}` : ""}.`
				: "Tedix's default.",
		},
	];
	if (!same)
		for (const rule of routing.rules)
			items.push({
				title: `${rule.kind} → ${toolNames(rule.tools)}`,
				plain: true,
			});
	if (routing.file)
		items.push({
			title: "Rules file",
			action: {
				label: "Open",
				kind: "plain",
				command: { type: "panel", name: "open-routing" },
			},
		});
	return items;
}

export type AppearanceChoice = Appearance;
