import { join } from "node:path";
import { z } from "zod";

export const threadHostOptionsSchema = z.record(
	z.string().min(1),
	z.union([z.string().min(1), z.boolean()]),
);

type ThreadHostOptions = z.infer<typeof threadHostOptionsSchema>;

export function parseThreadHostModel(value: string | undefined) {
	const separator = value?.indexOf("/") ?? -1;
	const provider = value?.slice(0, separator);
	const model = value?.slice(separator + 1);
	if (
		separator <= 0 ||
		!provider ||
		!/^[\w.-]{1,80}$/.test(provider) ||
		!model ||
		/\s/.test(model)
	)
		throw new Error('Thread host routes need model "provider-instance/model"');
	return { provider, model };
}

export interface ThreadHostTurnReceipt {
	marker: string;
	runId?: string;
}

export interface ThreadHostStatus {
	environmentId: string;
	capabilities: string[];
	providers: Array<{
		id: string;
		available: boolean;
		headroom(model: string, now: number, maxAgeMs: number): number | undefined;
	}>;
}

export class ThreadHostTurnUnconfirmedError extends Error {}

export interface ThreadHostAdapter {
	probe(): Promise<ThreadHostStatus>;
	prepare(
		source: string,
		worktree: string,
		model: string | undefined,
		options: ThreadHostOptions | undefined,
		title: string,
		resume?: string,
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
	watch(
		threadId: string,
		runId: string,
		onRead?: (identity: { provider: string; model: string }) => void,
		stopDeadline?: number,
	): Promise<{ exit: number; message: string }>;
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
