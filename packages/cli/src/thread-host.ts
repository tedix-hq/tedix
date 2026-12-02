import { join } from "node:path";
import type { z } from "zod";
import type { threadHostOptionsSchema } from "@tedix/api-contract/schemas/runner-policy";
import type { BudgetSnapshot } from "./lane-routing";
import type { LaneObservation } from "./lane-telemetry";
import type { AgentAdapter, AgentProbe } from "./agent-adapter";

type ThreadHostOptions = z.infer<typeof threadHostOptionsSchema>;

export interface ThreadHostTurnReceipt {
	marker: string;
	runId?: string;
}

export interface ThreadHostTelemetrySnapshot {
	usage: LaneObservation["usage"];
	usageSamples?: NonNullable<LaneObservation["usageSamples"]>;
	tools: Record<string, number>;
	turns: number;
}

export interface ThreadHostStatus {
	environmentId: string;
	capabilities: string[];
	providers: Array<{
		id: string;
		name?: string;
		available: boolean;
		status?: string;
		models?: Array<{ id: string; label?: string }>;
		headroom(model: string, now: number, maxAgeMs: number): number | undefined;
		quota?(model: string): BudgetSnapshot | undefined;
	}>;
}

export class ThreadHostTurnUnconfirmedError extends Error {}

/** Compatibility operations used by runners until they move to AgentSession. */
export interface ThreadHostOperations {
	probe(): Promise<ThreadHostStatus>;
	prepare(
		source: string,
		worktree: string,
		model: string | undefined,
		options: ThreadHostOptions | undefined,
		title: string,
		resume?: string,
		setupId?: string,
	): Promise<{
		thread: { id: string; cliVersion: string };
		model: string;
		modelProvider: string;
	}>;
	start(
		cwd: string,
		model: string,
		options: ThreadHostOptions,
		brief: string,
	): Promise<{
		threadId: string;
		runId: string;
		link?: string;
	}>;
	state(threadId: string): Promise<{
		activeRunId: string | null;
		latestRunId: string | null;
		idle: boolean;
	}>;
	send(threadId: string, brief: string): Promise<string>;
	recover(threadId: string, receipt: ThreadHostTurnReceipt): Promise<string>;
	interrupt(threadId: string, runId: string): Promise<void>;
	confirmStallSafe?(
		threadId: string,
		runId: string,
		progress: string,
	): Promise<boolean>;
	watch(
		threadId: string,
		runId: string,
		onRead?: (
			identity: {
				provider: string;
				model: string;
				liveness?: { progress: string; busy: boolean };
			} & Partial<ThreadHostTelemetrySnapshot>,
		) => void,
		stopDeadline?: number,
	): Promise<
		{ exit: number; message: string } & Partial<ThreadHostTelemetrySnapshot>
	>;
}

export interface ThreadHostAdapter extends ThreadHostOperations, AgentAdapter {
	probe(): Promise<ThreadHostStatus & AgentProbe>;
}

declare const __TEDIX_THREAD_HOST_MODULE__: string;

// Both the source CLI and the standalone build resolve one bundled integration.
export function threadHostModulePath() {
	const adapters = [
		...new Bun.Glob("*/thread-host-adapter.ts").scanSync({
			cwd: join(import.meta.dir, "integrations"),
		}),
	];
	if (adapters.length !== 1)
		throw new Error("Expected one bundled thread host integration");
	return `./integrations/${adapters[0]}`;
}

let adapter: Promise<ThreadHostAdapter> | undefined;

export function loadThreadHost(): Promise<ThreadHostAdapter> {
	return (adapter ??= (
		typeof __TEDIX_THREAD_HOST_MODULE__ === "string"
			? import(__TEDIX_THREAD_HOST_MODULE__)
			: import(threadHostModulePath())
	).then((integration) => integration.default));
}
