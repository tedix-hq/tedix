import { DESKTOP_LINK_TOOL } from "@tedix/api-contract/utils/desktop-shell";
import { openAgentApp } from "./agent-tool-controls";
import type { PanelApi, PanelState } from "./api";
import { act, checkAgain } from "./setup-controls";
import type { StepRun } from "./setup-runtime";
import type { ToolRow } from "./setup-tools";
import { agentConnectionProblem, tedixAccountSummary } from "./tool-connection";
import { button } from "./ui-dom";

declare const tedixShell: PanelApi;

/** The tool confirmed its connection to Tedix. */
const connected = (tool: ToolRow) =>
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

export const runnerFor = (state: PanelState, tool: ToolRow) =>
	state.status.runners.find(
		(runner) =>
			runner.organization === state.setup.organization &&
			runner.executor === tool.executor,
	);

/** What one coding tool row says and offers now. */
interface ToolView {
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
