import { formatNumber } from "@/lib/format";
import {
	checkAgainDesc,
	orgName,
	type PanelActionDesc,
	type PanelCommand,
} from "./desktop-panel";
import type {
	AgentGrant,
	Connection,
	PanelLink,
	PanelState,
	RunnerRow,
	SetupAction,
	StepRun,
	ToolRow,
} from "./desktop-shell";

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
			(tool.id === "t3" ||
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
	t3: "t3-app",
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
