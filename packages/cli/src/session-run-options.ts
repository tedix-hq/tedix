import type { NativeProviderActivity } from "@tedix/api-contract/schemas/dispatcher-health";
import type { AgentFailure, AgentSessionSnapshot } from "./agent-adapter";
import type { CodexProviderRequest } from "./codex-lane-thread";
import type { LaneAgent, LaneAgentTurnResult } from "./lane-agent";
import type { DevinWorkBridge } from "./devin-work-bridge";
import type { AcpLaneState } from "./acp-lane-session";
import type { LaneLimitState, RunLimits } from "./lane-limits";
import type { LaneObservation } from "./lane-telemetry";
import type { LaneSessionDelivery, ManagedLaneSession } from "./lane-session";
import type { LaneStep } from "./lane-step-text";
import type { createLaneReporter } from "./lane-reporter";
import { resolveCliSelectors } from "./organization-target";

export interface SessionRunDeps {
	report?: ReturnType<typeof createLaneReporter>["report"];
	heartbeatMs?: number;
	limits?: RunLimits;
	limitState?: LaneLimitState;
	onLimitState?: (state: LaneLimitState) => void;
	sessionKey?: string;
	usageSince?: number;
	label?: string;
	cwd?: string;
	childScope?: { workspace: string; organization: string };
	detachedChild?: boolean;
	detachedOutputDirectory?: string;
	/** A dispatcher drains its children and owns process shutdown itself. */
	forwardSignals?: boolean;
	/** The caller already holds an admitted Attempt for this Work. */
	admitted?: boolean;
	/** Temporary own-key credentials for this Attempt's agent; kept in memory. */
	providerEnv?: NodeJS.ProcessEnv;
	/** The test accounts' addresses for an admitted lane; kept in memory. */
	testSignInEnv?: NodeJS.ProcessEnv;
	agentIdentity?: { session: string; principal: string };
	configured?: {
		storeDir: string;
		provider: string;
		renewCredential: () => Promise<void>;
	};
	devinWorkBridge?: DevinWorkBridge;
	acp?: AcpLaneState;
	bindAcpSession?: (id: string) => void;
	managedSession?: LaneSessionDelivery & {
		open: () => Promise<ManagedLaneSession>;
	};
	/** Renews an admitted Devin lane's own Tedix credential outside its sandbox. */
	writeLaneAgentCredential?: (input: {
		workspace: string;
		sessionKey: string;
		storeDir: string;
	}) => Promise<unknown>;
	deliverWorkNote?: (note: string) => Promise<void>;
	nativeAgent?: {
		agent: LaneAgent;
		outputSchema?: object;
		outputPath?: string;
		pending?: NonNullable<AgentSessionSnapshot["pending"]>;
		/**
		 * The terminal result a previous dispatcher stored for this turn. It
		 * is replayed in place of the turn, so a finished turn is never sent again.
		 */
		terminal?: LaneAgentTurnResult;
		checkpoint: (snapshot: AgentSessionSnapshot) => void;
		onTurnStarted: () => void;
		/**
		 * The turn's terminal result is in hand. The dispatcher stores it in
		 * place of the recovery marker before anything else happens.
		 */
		onTerminal?: (result: LaneAgentTurnResult) => void;
		onProviderRequest?: (request: CodexProviderRequest) => boolean;
	};
	canStart?: () => boolean;
	onSpawn?: (pid: number, awaitingTurn?: boolean) => void;
	onAgentEvent?: (observedAt: number) => void;
	/** A bounded summary of what the agent just did, for the run's log. */
	onAgentStep?: (step: LaneStep) => void;
	onTelemetry?: (value: LaneObservation, failure?: AgentFailure) => void;
	onContextSamples?: (samples: LaneObservation["usageSamples"]) => void;
	onRunnerSample?: (
		value: Pick<LaneObservation, "model" | "usage" | "usageSamples">,
	) => void;
	onFailure?: (error: unknown, step: string) => void;
	onNativeActivity?: (value: NativeProviderActivity) => void;
	providerStallMs?: number;
	confirmProviderStallSafe?: (input: {
		executable: string;
		sessionKey: string;
		marker: string;
	}) => Promise<boolean>;
}

export function readSessionOptions(
	args: string[],
	childScope: SessionRunDeps["childScope"],
) {
	const separator = args.indexOf("--");
	const before = separator < 0 ? args : args.slice(0, separator);
	const command = separator < 0 ? [] : args.slice(separator + 1);
	const options = new Map<string, string>();
	const scope: string[] = [];
	let apply = false;
	for (let i = 1; i < before.length; i++) {
		const key =
			before[i] === "--session-transcript" ? "--lane-transcript" : before[i]!;
		if (key === "--apply") {
			apply = true;
			continue;
		}
		if (
			![
				"--input",
				"--input-file",
				"--lane-transcript",
				"--executor",
				"--brief",
				"--project",
				"--model",
				"--model-options",
				"--reasoning",
				"--permission",
				"--rate-scope",
				"--work-item",
				"--transcript",
				"--telemetry",
				"-w",
				"--workspace",
				"--organization",
			].includes(key)
		)
			throw new Error(`Unknown session option ${key}`);
		const value = before[++i];
		if (!value) throw new Error(`${key} needs a value`);
		if (["-w", "--workspace", "--organization"].includes(key))
			scope.push(key, value);
		options.set(key, value);
	}
	const selectors = {
		workspace: options.get("--workspace") ?? options.get("-w"),
		organization: options.get("--organization"),
	};
	const target = resolveCliSelectors(
		{
			...selectors,
			...childScope,
		},
		{ fallbackWorkspace: "" },
	);
	return { command, options, scope, apply, target };
}
