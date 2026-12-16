import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import type { PanelApi, PanelState } from "./api";
import { icon, type IconName } from "./icons";
import type { StepRun } from "./setup-runtime";
import type { ToolRow } from "./setup-tools";
import type { RunnerRow } from "./status";
import { agentConnectionProblem, tedixAccountSummary } from "./tool-connection";

/**
 * What Settings and the first-run setup share: small element
 * helpers and the coding tool rows. Both pages are
 * plain DOM drawn from the state the app sends.
 */
declare const tedixShell: PanelApi;

export type Child = Node | string | false | undefined | null;
export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	className = "",
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const node = document.createElement(tag);
	if (className) node.className = className;
	node.append(...children.filter((child): child is Node | string => !!child));
	return node;
}

/** Buttons whose action still runs, by key: the words they show meanwhile. */
const running = new Map<string, string>();
/** Buttons that just finished, by key: a short result such as "Copied". */
const finished = new Map<string, string>();
let ranChanged = () => {};
/** The page redraws when a button starts or stops working. */
export function onButtonsChange(redraw: () => void): void {
	ranChanged = redraw;
}

export interface ButtonOptions {
	/** Shown with a spinner from the click until the action settles, e.g. "Checking…". */
	pending?: string;
	/** Shown for a moment after the action succeeds, e.g. "Copied". */
	done?: string;
	/** Tells apart buttons with the same words, such as each row's "Open". */
	key?: string;
}

/**
 * A button. When its action returns a promise and `pending` is given, it
 * shows a spinner and those words at once and stays disabled until the
 * action settles, across redraws; the row then shows the result.
 */
export function button(
	label: string,
	kind: "primary" | "plain" | "quiet" | "link",
	click: () => unknown,
	disabled = false,
	options: ButtonOptions = {},
): HTMLButtonElement {
	const key = options.key ?? label;
	const busy = running.get(key);
	const result = finished.get(key);
	const node = el(
		"button",
		kind === "link" ? "link" : `btn ${kind === "plain" ? "" : kind}`,
		busy !== undefined && el("span", "spinner"),
		busy ?? result ?? label,
	);
	node.type = "button";
	node.disabled = disabled || busy !== undefined;
	if (busy !== undefined) node.setAttribute("aria-busy", "true");
	node.dataset.key = key;
	node.onclick = () => {
		const outcome = click();
		if (!(outcome instanceof Promise)) return;
		if (options.pending) {
			running.set(key, options.pending);
			ranChanged();
		}
		void outcome.then(
			() => {
				running.delete(key);
				if (options.done) {
					finished.set(key, options.done);
					setTimeout(() => {
						finished.delete(key);
						ranChanged();
					}, 1500);
				}
				ranChanged();
			},
			() => {
				running.delete(key);
				ranChanged();
			},
		);
	};
	return node;
}

export const act = (action: Parameters<PanelApi["setup"]>[0], id?: string) =>
	tedixShell.setup(action, id);

const CHECKING = { pending: "Checking…", key: "check" };
/** Looks for coding tools and their state again. */
export const checkAgain = (label = "Check again") => {
	const node = button(label, "quiet", () => act("check"), false, CHECKING);
	node.classList.add("recheck");
	return node;
};

/** The Mac app each coding tool comes with, for its icon. */
export const TOOL_APPS: Record<
	string,
	"chatgpt" | "claude" | "t3" | "cursor" | "antigravity" | "devin" | "opencode"
> = {
	codex: "chatgpt",
	claude: "claude",
	t3: "t3",
	cursor: "cursor",
	antigravity: "antigravity",
	devin: "devin",
	opencode: "opencode",
};

export const TOOL_ICONS: Record<string, IconName> = {
	claude: "prompt",
	codex: "brackets",
	t3: "window",
	cursor: "arrow",
	antigravity: "arrow",
	devin: "cube",
	opencode: "braces",
};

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

/** The address chat apps connect to. */
export const TEDIX_MCP_ADDRESS = "https://connect.mcp.tedix.dev/mcp";

export const CHATGPT_CHAT_SUB =
	"Check or sign in to Tedix in your ChatGPT workspace under Plugins → Tedix. To add a custom MCP server, use a workspace that allows it.";

/** Adding Tedix to ChatGPT chat as a custom MCP server, on chatgpt.com. */
export function chatgptChatSteps(): HTMLElement {
	const step = (text: string, control?: Child) =>
		el("li", "", el("span", "", text), control);
	return el(
		"div",
		"steps",
		el(
			"ol",
			"",
			step(
				"Copy the Tedix address.",
				button(
					"Copy",
					"plain",
					() => tedixShell.copy(TEDIX_MCP_ADDRESS),
					false,
					{ done: "Copied", key: "copy-chatgpt-address" },
				),
			),
			step(
				"If Tedix is missing, choose + → Add custom MCP server, name it Tedix and paste the address.",
			),
			step(
				"Keep OAuth for sign-in, accept the warning, choose Create as a plugin and sign in to Tedix.",
			),
		),
	);
}

/**
 * What the Claude (Cowork) row says and offers now: Connect opens Claude's
 * own add-connector dialog with Tedix filled in, and the row says Connected
 * once the account's connector checks in. The plugin file stays as a
 * fallback for Claude setups that cannot add a custom connector.
 */
export function claudeCowork(state: PanelState): {
	sub: string;
	connected: boolean;
	working?: string;
	control?: HTMLElement;
	below?: HTMLElement | false;
} {
	const connection = state.setup.cowork.connection;
	if (connection === "signed-in")
		return {
			sub: "Tedix works in Claude chat and Cowork.",
			connected: true,
		};
	if (connection === "checking")
		return { sub: CLAUDE_PLUGIN_SUB, connected: false, working: "Checking…" };
	const added = connection === "signed-out";
	return {
		sub: added
			? "Tedix is added to Claude. Connect it under Customize → Connectors → Tedix."
			: connection === "unknown"
				? "Connect, then open the Code tab in Claude once so Tedix can check the connection."
				: CLAUDE_PLUGIN_SUB,
		connected: false,
		control: el(
			"span",
			"controls",
			added
				? button("Open Connectors", "plain", () =>
						tedixShell.open("claude-connectors"),
					)
				: button("Connect Claude", "plain", () =>
						tedixShell.open("connect-claude"),
					),
			checkAgain(),
		),
		below:
			!added &&
			el(
				"p",
				"",
				"Can’t add a connector? ",
				button("Save the plugin file", "link", () =>
					tedixShell.action("save-claude-plugin"),
				),
				" and choose Add → Upload plugin in Claude.",
			),
	};
}

export function openAgentApp(state: PanelState, tool: ToolRow) {
	const app = tool.id === "codex" ? "chatgpt" : tool.id;
	if (
		app !== "claude" &&
		app !== "chatgpt" &&
		app !== "t3" &&
		app !== "cursor" &&
		app !== "antigravity" &&
		app !== "devin" &&
		app !== "opencode"
	)
		return;
	if (!state.setup.desktopApps[app]) return;
	if (tool.found === "found" && !tool.desktop) return;
	return button(
		app === "chatgpt" &&
			tool.readVerified &&
			(tool.hookTrust === "untrusted" || tool.hookTrust === "unknown")
			? "Allow Tedix in ChatGPT"
			: `Open ${app === "chatgpt" ? "ChatGPT" : app === "claude" ? "Claude" : tool.name}`,
		"quiet",
		() => tedixShell.open(`${app}-app`),
	);
}

export const orgName = (id: string) => id.replace(/^org_/, "");
export const person = ({ name, email }: { name: string; email: string }) =>
	name || email || "your account";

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
			runner.organization === state.setup.organization &&
			runner.executor === tool.executor,
	);

/** What one coding tool row says and offers now. */
export interface ToolView {
	sub: string;
	tone?: "good" | "warn" | "bad";
	/** The one next step, as a button. */
	action?: HTMLButtonElement;
	/** Connection verified, with a running runner when showing tasks. */
	ready: boolean;
	working?: string;
	error?: string;
	/** What the failed step printed, behind a "Details" link. */
	details?: string;
	retry?: () => void;
	cancel?: () => void;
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
	const keys = ["account", DESKTOP_LINK_TOOL, "verify"].map(
		(kind) => [kind, steps[`${kind}:${tool.id}`]] as const,
	);
	const running = view === "tasks" ? steps[`run:${tool.executor}`] : undefined;
	const busy =
		(running?.working ? (["run", running] as const) : undefined) ??
		keys.find(([, ran]) => ran?.working);
	if (busy) {
		const [kind, ran] = busy;
		const key = `${kind}:${kind === "run" ? tool.executor : tool.id}`;
		const browser =
			(kind === "account" || kind === DESKTOP_LINK_TOOL || kind === "run") &&
			(ran as StepRun).address?.startsWith("https://");
		return {
			sub: "",
			ready: false,
			working:
				kind === "account"
					? "Finish signing in in your browser…"
					: (ran as StepRun).working,
			action: browser
				? button(
						ran?.approval ? "Open approval" : "Open sign-in again",
						"plain",
						() => act("open-sign-in", key),
					)
				: undefined,
			cancel: kind !== "run" || browser ? () => act("cancel", key) : undefined,
		};
	}
	const failed =
		(running?.error ? (["run", running] as const) : undefined) ??
		keys.find(([, ran]) => ran?.error);
	const again: Record<string, Parameters<typeof act>[0]> = {
		account: "account-sign-in",
		[DESKTOP_LINK_TOOL]: DESKTOP_LINK_TOOL,
		verify: "verify",
		run: "run-tasks",
	};
	const failedAddress = (failed?.[1] as StepRun | undefined)?.address;
	const failedKey = failed
		? `${failed[0]}:${failed[0] === "run" ? tool.executor : tool.id}`
		: "";
	const base = failed
		? {
				error: (failed[1] as StepRun).error,
				details: (failed[1] as StepRun).details,
				action: failedAddress?.startsWith("https://")
					? button(
							failed?.[1]?.approval ? "Open approval" : "Open sign-in again",
							"plain",
							() => act("open-sign-in", failedKey),
						)
					: undefined,
				retry: () =>
					act(
						failed[0] === "verify" && tool.connection === "signed-out"
							? DESKTOP_LINK_TOOL
							: again[failed[0]]!,
						tool.id,
					),
			}
		: {};
	if (running?.error) return { ...base, ready: false, sub: "" };
	const plain = (
		label: string,
		action: Parameters<typeof act>[0],
		pending: string,
	) =>
		button(label, "plain", () => act(action, tool.id), false, {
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
					? plain("Connect", DESKTOP_LINK_TOOL, "Connecting…")
					: undefined,
		};
	if (tool.tedix === "unknown")
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: `Tedix couldn’t check ${tool.name}.`,
			action: checkAgain("Try again"),
		};
	if (!tool.enabled)
		return {
			...base,
			ready: false,
			tone: "warn",
			sub: `Tedix is turned off in ${tool.name}`,
			action: checkAgain(),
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
					? button("Remove", "plain", () =>
							tedixShell.open("claude-connectors"),
						)
					: problem.action === "check"
						? checkAgain("Try again")
						: tool.canSignIn
							? plain(
									problem.action === "account"
										? "Sign in as you"
										: tool.connection === "signed-out"
											? "Sign in"
											: "Sign in again",
									DESKTOP_LINK_TOOL,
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
			action: plain("Sign in", DESKTOP_LINK_TOOL, "Signing in…"),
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
					? button("Open ChatGPT", "quiet", () =>
							tedixShell.open("chatgpt-app"),
						)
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
	if (runner.online !== true)
		return {
			...base,
			ready: false,
			tone: runner.problem ? "warn" : undefined,
			sub: state.app.paused
				? "Paused"
				: runner.problem
					? "Not running"
					: runner.online === false
						? "Waiting for the organization to see this runner online…"
						: "Checking the organization heartbeat…",
		};
	return { ...base, ready: true, sub: "Running tasks" };
}

/**
 * Check this Mac: the first thing on this Mac to fix, in one plain sentence,
 * and the button that fixes it. The checks run in the order things depend on
 * each other: the command-line tool, sign-in, Tedix reachable, each connected
 * agent (plugin, connection, hooks), session reporting, tasks, the folder.
 * Undefined: everything checked works.
 */
export function nextFix(
	state: PanelState,
): { text: string; fix?: HTMLElement } | undefined {
	const { setup } = state;
	const step = (key: string) => setup.steps[key]?.error;
	if (setup.cli.kind === "missing")
		return {
			text: "Tedix could not set up its command-line tool. Quit and open Tedix again; if this stays, install the app again.",
		};
	if (setup.app.state === "out")
		return {
			text: "Sign in to Tedix.",
			fix: button("Sign in", "plain", () => act("app-sign-in"), false, {
				pending: "Signing in…",
				key: "app-sign-in",
			}),
		};
	if (!setup.signedIn && state.status.runners.some((runner) => runner.enabled))
		return {
			text: "This Mac's Tedix sign-in ended, so tasks wait. Sign in again.",
			fix: button("Sign in again", "plain", () => act("sign-in"), false, {
				pending: "Signing in…",
				key: "sign-in",
			}),
		};
	if (setup.reach === "unavailable")
		return {
			text: "Tedix could not be reached. Check your connection, then check again.",
			fix: checkAgain(),
		};
	// The same agents and rule as the dot on Agents in Settings.
	for (const tool of foundTools(state)) {
		const named = namedAgentTool(tool);
		const view = toolView(state, named);
		if (view.working) continue;
		if (view.error)
			return {
				text: `${named.name}: ${view.error}`,
				fix: view.retry
					? button("Try again", "plain", view.retry)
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
			fix: checkAgain("Try again"),
		};
	if (
		!state.app.paused &&
		((Boolean(state.app.problem) && state.app.runnerState !== "starting") ||
			state.status.runners.some(
				(runner) => runner.enabled && !runner.running && runner.problem,
			))
	)
		return {
			text: "Tasks are not running on this Mac.",
			fix: button(
				"Restart",
				"plain",
				() => tedixShell.action("restart"),
				false,
				{
					pending: "Restarting…",
					key: "runners",
				},
			),
		};
	if (step("folder"))
		return {
			text: step("folder")!,
			fix: button("Choose folder", "plain", () => act("choose-folder")),
		};
	return undefined;
}

/** Runner entries for no known tool, such as one for any coding tool. */
export const otherRunners = (state: PanelState): RunnerRow[] =>
	state.status.runners.filter(
		(runner) =>
			runner.organization === state.setup.organization &&
			!state.setup.tools.some((tool) => tool.executor === runner.executor),
	);

/** Puts focus back on the element with the same key after a redraw. */
export function keepFocus(redraw: () => void): void {
	const active = document.activeElement as HTMLElement | null;
	const key = active?.dataset?.key;
	const caret =
		active instanceof HTMLInputElement && active.type !== "checkbox"
			? active.selectionStart
			: null;
	redraw();
	if (!key) return;
	const again = [...document.querySelectorAll<HTMLElement>("[data-key]")].find(
		(node) => node.dataset.key === key,
	);
	again?.focus();
	if (again instanceof HTMLInputElement && caret !== null)
		again.setSelectionRange(caret, caret);
}
