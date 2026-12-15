import { INTERACTIVE_KEY_HINTS, gatewayHost } from "./banner";
import {
	findCommand,
	formatInteractiveCommandHelp,
	interactiveSlashCommands,
} from "./commands";
import { getCurrentWorkspace, listWorkspaces } from "./credential-store";
import type { TerminalOutput } from "./format";
import type { LiveActivityPanel } from "./live-panel";
import { firstWord } from "./shared";

/** List logged-in workspaces and distinguish this process from the next launch. */
export function printWorkspaceList(
	connectedWorkspace: string,
	sink: TerminalOutput,
): void {
	const selectedWorkspace = getCurrentWorkspace();
	const workspaces = listWorkspaces();
	if (workspaces.length === 0) {
		sink.log("No workspaces yet — run `tedix login`.");
		return;
	}
	sink.log("Workspaces (· connected now; * selected for next launch):");
	for (const w of workspaces) {
		const connected = w.name === connectedWorkspace ? "·" : " ";
		const selected = w.name === selectedWorkspace ? "*" : " ";
		sink.log(
			`  ${connected}${selected} ${w.name.padEnd(24)} ${gatewayHost(w.mcpUrl ?? "")}`,
		);
	}
}

/** Print a static control index without duplicating the live activity panel. */
export function printInFlightRunSnapshot(
	panel: LiveActivityPanel,
	sink: TerminalOutput = console,
): void {
	const states = panel.getStates();
	if (states.length === 0) {
		sink.log("No in-flight runs.");
		return;
	}
	sink.log(`${states.length} run${states.length === 1 ? "" : "s"} in flight:`);
	for (const state of states) {
		const status = state.summary?.status ?? "running";
		const target = state.summary?.targetTediLabel
			? ` → ${state.summary.targetTediLabel}`
			: "";
		sink.log(
			`  ${state.entry.homeRunId} · ${state.entry.label} · ${status}${target}`,
		);
	}
	sink.log("Controls: /steer <id> <instruction> · /cancel <id> [reason]");
}

const IMMEDIATE_INK_COMMANDS = new Set([
	"activity",
	"clear",
	"exit",
	"help",
	"new",
	"quit",
	"runs",
	"use",
	"wait",
	"workspaces",
]);

export function shouldShowInkThinking(line: string): boolean {
	if (!line.startsWith("/")) return true;
	const [name] = firstWord(line.slice(1));
	const knownInteractiveCommand = interactiveSlashCommands().some(
		(command) => command.name === name,
	);
	if (!findCommand(name) && !knownInteractiveCommand) return false;
	return !IMMEDIATE_INK_COMMANDS.has(name);
}

/** Command-specific copy for deterministic remote reads in the Ink surface. */
export function inkThinkingLabel(line: string): string | undefined {
	if (!line.startsWith("/")) return undefined;
	const [name] = firstWord(line.slice(1));
	if (name === "sessions") return "Loading sessions";
	if (name === "resume") return "Loading session";
	return undefined;
}

/** Interactive commands and the keyboard controls discoverable at startup. */
export function formatInkInteractiveHelp(): string {
	return `${formatInteractiveCommandHelp()}\n\n${INTERACTIVE_KEY_HINTS.join("\n")}`;
}
