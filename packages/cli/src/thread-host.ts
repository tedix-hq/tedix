import { join } from "node:path";
import {
	parseThreadHostModel,
	threadHostOptionsSchema,
} from "@tedix/api-contract/schemas/runner-policy";
import type { BudgetSnapshot } from "./lane-routing";
import type { AgentAdapter, AgentProbe } from "./agent-adapter";

export interface ThreadHostTurnReceipt {
	marker: string;
	runId?: string;
}

export interface ThreadHostStatus {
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
		models?: Array<{ id: string; label?: string }>;
		headroom(model: string, now: number, maxAgeMs: number): number | undefined;
		quota?(model: string): BudgetSnapshot | undefined;
		planQuota?(): BudgetSnapshot | undefined;
		refreshQuota?(model: string): Promise<BudgetSnapshot | undefined>;
	}>;
}

export interface ThreadHostSetupStatus {
	host: "thread-host";
	name: string;
	found: boolean;
	installed: boolean;
	enabled?: boolean;
	version?: string;
	serverRunning: boolean;
	account?: "signed-in" | "signed-out" | "unknown";
	problem?: string;
}

export interface ThreadHostAdapter extends AgentAdapter {
	probe(): Promise<ThreadHostStatus & AgentProbe>;
	productName?: string;
	settingsPath?(env?: NodeJS.ProcessEnv): string;
	setup?(env?: NodeJS.ProcessEnv): { settingsPath: string; backup?: string };
	remove?(env?: NodeJS.ProcessEnv): string[];
	setupStatus?(env?: NodeJS.ProcessEnv): ThreadHostSetupStatus;
	verifySetup?(): Promise<void>;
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

export const hostedAgentAdapters = new Map([
	[
		"thread-host",
		{
			load: loadThreadHost,
			parseRoute: parseThreadHostModel,
			parseSettings: (value: unknown) => threadHostOptionsSchema.parse(value),
		},
	],
]);
