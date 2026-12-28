import { computer } from "@/lib/this-computer";
import {
	checkAgainDesc,
	type PanelActionDesc,
	type PanelCommand,
} from "./desktop-panel";
import {
	foundTools,
	namedAgentTool,
	runnerFor,
	toolView,
} from "./desktop-panel-agents";
import type { PanelState, ToolRow } from "./desktop-shell";

/** Tasks should run on this Mac, but do not. A Mac with no agent on is fine. */
export const tasksStopped = (now: PanelState) => {
	const enabled = now.status.runners.filter((runner) => runner.enabled);
	return (
		!now.app.paused &&
		enabled.length > 0 &&
		((Boolean(now.app.problem) && now.app.runnerState !== "starting") ||
			enabled.some((runner) => !runner.running && runner.problem))
	);
};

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
			text: `Sign in to Tedix again so this ${computer} can receive work.`,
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
	if (tasksStopped(state))
		return {
			text: `This ${computer} can’t receive work right now.`,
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
