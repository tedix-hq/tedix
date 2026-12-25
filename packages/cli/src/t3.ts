import { join } from "node:path";
import {
	parseT3Model,
	t3OptionsSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import type { BudgetSnapshot } from "./scheduler-budget";
import type { AgentAdapter, AgentProbe } from "./agent-adapter";

export interface T3TurnReceipt {
	marker: string;
	runId?: string;
	stopRequested?: true;
	stopCheck?: T3StopCheck;
	abandoned?: true;
}

export interface T3StopCheck {
	runId: string;
	activity: string;
	unchangedSince: number;
}

export type T3RetainedTurnStatus =
	| { status: "pending"; check?: T3StopCheck }
	| { status: "stopped" }
	/** A later run on the thread owns the checkout; the runner leaves it alone. */
	| { status: "superseded"; runId: string; laterRunId: string }
	| { status: "abandoned"; runId: string; provider: string; model: string };

export interface T3Status {
	environmentId: string;
	/** The host app's own name, supplied by its native integration. */
	productName?: string;
	capabilities: string[];
	providers: Array<{
		id: string;
		driver?: string;
		name?: string;
		available: boolean;
		status?: string;
		version?: string;
		account?: string;
		versionIssue?: "unsupported" | "update-available";
		recommendedVersion?: string;
		models?: Array<{ id: string; label?: string }>;
		headroom(model: string, now: number, maxAgeMs: number): number | undefined;
		quota?(model: string): BudgetSnapshot | undefined;
		planQuota?(): BudgetSnapshot | undefined;
		refreshQuota?(model: string): Promise<BudgetSnapshot | undefined>;
	}>;
}

export interface T3SetupStatus {
	host: "t3";
	name: string;
	found: boolean;
	installed: boolean;
	enabled?: boolean;
	version?: string;
	serverRunning: boolean;
	account?: "signed-in" | "signed-out" | "unknown";
	problem?: string;
}

export interface T3Adapter extends AgentAdapter {
	probe(): Promise<T3Status & AgentProbe>;
	productName?: string;
	settingsPath?(env?: NodeJS.ProcessEnv): string;
	setup?(env?: NodeJS.ProcessEnv): { settingsPath: string; backup?: string };
	remove?(env?: NodeJS.ProcessEnv): string[];
	setupStatus?(env?: NodeJS.ProcessEnv): T3SetupStatus;
	verifySetup?(): Promise<void>;
	stopRetainedTurn?(
		threadId: string,
		turn: T3TurnReceipt,
	): Promise<T3RetainedTurnStatus>;
	readRetainedUsage?(
		threadId: string,
		turns: readonly T3TurnReceipt[],
		managed: { workItemId: string; cwd: string | undefined },
	): Promise<import("./agent-adapter").AgentTurnTelemetry["usageSamples"]>;
	/** Threads in the requested view; `busy` while a run or request is open. */
	listThreads?(view?: "archived"): Promise<T3ThreadRow[]>;
	/** Archive keeps the transcript; an archived thread is done. */
	archiveThread?(
		threadId: string,
		turns: readonly T3TurnReceipt[],
		claim: () => boolean,
	): Promise<boolean>;
	/** Deletes a thread and its stored transcript from the T3 host's store. */
	deleteThread?(threadId: string): Promise<void>;
	/** Projects, each with the folder it is rooted in. */
	listProjects?(): Promise<T3ProjectRow[]>;
	/** Removes a project without threads; its folder stays. */
	removeProject?(projectId: string): Promise<void>;
}

export interface T3ProjectRow {
	id: string;
	workspaceRoot: string;
}

export interface T3ThreadRow {
	id: string;
	worktreePath: string | null;
	busy: boolean;
	pinned?: boolean;
	/** When the thread was archived, for threads listed in the archived view. */
	archivedAt?: string;
}

declare const __TEDIX_T3_MODULE__: string;

// Both the source CLI and the standalone build resolve one bundled integration.
export function t3ModulePath() {
	const adapters = [
		...new Bun.Glob("*/t3-adapter.ts").scanSync({
			cwd: join(import.meta.dir, "integrations"),
		}),
	];
	if (adapters.length !== 1)
		throw new Error("Expected one native T3 integration");
	return `./integrations/${adapters[0]}`;
}

let adapter: Promise<T3Adapter> | undefined;

export function loadT3(): Promise<T3Adapter> {
	return (adapter ??= (
		typeof __TEDIX_T3_MODULE__ === "string"
			? import(__TEDIX_T3_MODULE__)
			: import(t3ModulePath())
	).then((integration) => integration.default));
}

export const hostedAgentAdapters = new Map([
	[
		"t3",
		{
			load: loadT3,
			parseRoute: parseT3Model,
			parseSettings: (value: unknown) => t3OptionsSchema.parse(value),
		},
	],
]);
