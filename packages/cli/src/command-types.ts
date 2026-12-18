import type { TerminalOutput } from "./format";
import type { InspectBundle, InspectViewOptions } from "./format-payloads";
import type { TedixHomeClient } from "./home-client";
import type { HomeRunSummary } from "./home-payload";
import type { GoalLoopEvaluator } from "./shared";
import type { ColorMode } from "./terminal";

/**
 * MCP Home operations are injected so command handlers stay free of transport
 * plumbing and the registry has no import cycle back into the entrypoint.
 */
export interface HomeOps {
	childEvidence(input: {
		childRunId: string;
		delegatedTediId: string;
	}): Promise<unknown>;
	childTree(conversationId: string): Promise<unknown>;
	inspect(homeRunId: string): Promise<InspectBundle>;
	send(content: string): Promise<HomeRunSummary>;
}

export interface CommandContext {
	output?: TerminalOutput;
	channel?: string;
	client: TedixHomeClient;
	color: ColorMode;
	conversationId: string;
	cursor?: string;
	offset?: string;
	follow: boolean;
	goalBudgetUsd?: number;
	goalCondition?: string;
	goalEvaluator?: GoalLoopEvaluator;
	goalMaxTurns?: number;
	goalObjectiveId?: string;
	harnessVersionId?: string;
	includeArchived: boolean;
	inspectView?: InspectViewOptions;
	json: boolean;
	limit?: number;
	ops: HomeOps;
	/**
	 * Whether this invocation waits for settlement (true/undefined) or was an
	 * explicit `--no-poll` fire-and-forget dispatch (false). Drives the exit
	 * code for a run that is still executing when the CLI stops waiting.
	 */
	poll?: boolean;
	pollIntervalMs: number;
	/** Unjoined shell words, when the command came from argv. */
	positionals?: string[];
	search?: string;
}

export type CommandHandler = (
	args: string,
	ctx: CommandContext,
) => Promise<number>;

export interface CommandSpec {
	aliases?: string[];
	/** Positional argument shape for help, e.g. "<homeRunId> [note]". */
	argHint?: string;
	handler: CommandHandler;
	name: string;
	summary: string;
}
