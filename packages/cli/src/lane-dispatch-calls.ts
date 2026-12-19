import {
	CLI_ATTEMPT_BATCH_SIZE,
	ListWorkAttemptCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { createLaneReporter } from "./lane-reporter";
import { connectionNativeBootstrapCache } from "./native-bootstrap-cache";
import { DispatchReadTrace } from "./dispatch-read-trace";
import { AsyncLocalStorage } from "node:async_hooks";
import { setImmediate } from "node:timers/promises";
import { homedir } from "node:os";
import { selfCommand } from "./shared";
import { readJsonChild } from "./hooks/cli-json-read";
import type { WorkAttempt } from "./lane-receipts";

/**
 * Set while the dispatcher prepares a Work Item a person asked for in chat.
 * Until that item is admitted its calls skip the call queue, where they would
 * wait behind the calls of every running task.
 */
export const REQUEST_READ_ATTEMPTS = 3;
export const requestedRun = new AsyncLocalStorage<{ direct: boolean }>();
export function serialCalls(concurrency: () => number = () => 1) {
	const urgent: Array<() => Promise<void>> = [];
	const normal: Array<() => Promise<void>> = [];
	let active = 0;
	let urgentBurst = 0;
	let scheduled = false;
	const drain = () => {
		while ((urgent.length || normal.length) && active < concurrency()) {
			// Give admission a turn after three settlements, FIFO within each queue.
			const next =
				urgent.length && (urgentBurst < 3 || !normal.length) ? urgent : normal;
			urgentBurst = next === urgent ? urgentBurst + 1 : 0;
			active++;
			void next.shift()!().finally(() => {
				active--;
				drain();
			});
		}
	};
	return <T>(operation: () => Promise<T>, critical = false): Promise<T> =>
		new Promise<T>((resolve, reject) => {
			const queue = critical ? urgent : normal;
			queue.push(async () => {
				try {
					resolve(await operation());
				} catch (error) {
					reject(error);
				}
			});
			if (!scheduled) {
				scheduled = true;
				queueMicrotask(() => {
					scheduled = false;
					drain();
				});
			}
		});
}

/** Time one dispatcher read gets for its own gateway requests. */
export const READ_BUDGET_MS = 60_000;
/**
 * Ceiling for a read that waits out the shared gateway cooldown: the CLI
 * honours a Retry-After of up to 120 s plus up to 15 s of jitter, and a busy
 * login can be refused again right after one cooldown ends.
 */
export const READ_CEILING_MS = 5 * 60_000;

/**
 * Every CLI process on this machine waits out a gateway 429 for the same
 * login before it sends (see gateway-retry). A read still inside that shared
 * cooldown when its own deadline elapses has not sent its request yet, so it
 * gets the rest of the cooldown plus half a request budget instead of being
 * killed while it queues.
 */
export function cooldownGraceMs(cooldownUntil: number, now = Date.now()) {
	const remaining = cooldownUntil - now;
	return remaining > 0 ? remaining + READ_BUDGET_MS / 2 : 0;
}

export async function cli<T>(
	args: string[],
	env: NodeJS.ProcessEnv,
	cwd = homedir(),
	cooldownUntil: () => number = () => 0,
	readLimit?: number,
	logTrace: (record: Record<string, unknown>) => void = (record) =>
		console.error(JSON.stringify(record)),
): Promise<T> {
	const [executable, prefix] = selfCommand();
	const trace = env.TEDIX_DISPATCH_CALL_ID
		? new DispatchReadTrace(
				{
					callId: env.TEDIX_DISPATCH_CALL_ID,
					operation: env.TEDIX_DISPATCH_OPERATION!,
					queuedAt: Number(env.TEDIX_DISPATCH_QUEUED_AT),
					cooldownUntil: cooldownUntil(),
				},
				logTrace,
			)
		: undefined;
	try {
		return (await readJsonChild(
			executable,
			[...prefix, ...args, "--json"],
			readLimit ?? READ_BUDGET_MS,
			undefined,
			{
				cwd,
				env:
					readLimit === undefined
						? env
						: {
								...env,
								TEDIX_CLI_READ_DEADLINE_AT: String(Date.now() + readLimit),
							},
				trace,
				includeErrorMessage: true,
				deadlineGraceMs: () => cooldownGraceMs(cooldownUntil()),
				maxTimeoutMs: readLimit ?? READ_CEILING_MS,
			},
		)) as T;
	} finally {
		trace?.continued();
	}
}

export function latestLeaseAttempt(
	scope: string[],
	test?: { env: NodeJS.ProcessEnv; read: typeof cli },
) {
	// Reuse a scoped owner connection for lease reads. Starting a new CLI for
	// each batch spends the read deadline on startup and gateway discovery.
	const owner = createLaneReporter("work.list_work_attempt_cli_rows", {
		timeoutMs: LEASE_READ_BUDGET_MS,
		allowExplicitCredentials: true,
		bootstrapCache: connectionNativeBootstrapCache(),
	});
	const attempts = test
		? recentLeaseAttempts(scope, test.env, test.read, 1)
		: batchLeaseAttempts(1, async (input) =>
				ListWorkAttemptCliProjectionResultSchema.parse(
					await owner.report(input, scope),
				),
			);
	return async (id: string) => (await attempts(id))[0];
}

const LEASE_READ_BUDGET_MS = 10_000;
type AttemptPage = { workItemId: string; data: WorkAttempt[] };

export function recentLeaseAttempts(
	scope: string[],
	env: NodeJS.ProcessEnv,
	read: typeof cli,
	limit: 1 | 2,
) {
	return batchLeaseAttempts(limit, (input) =>
		read<{ pages?: AttemptPage[] }>(
			[
				...scope,
				"work",
				"attempts-projection",
				"--input",
				JSON.stringify(input),
			],
			env,
			undefined,
			undefined,
			LEASE_READ_BUDGET_MS,
		),
	);
}

function batchLeaseAttempts(
	limit: 1 | 2,
	read: (input: { workItemIds: string[]; limit: number }) => Promise<{
		pages?: AttemptPage[];
	}>,
) {
	// Expiry timers often fire together. Reserve a bounded queue for lease
	// reads, independent of ordinary dispatcher reads and renewals.
	const queue = serialCalls(() => 2);
	let batch: { ids: Set<string>; pages: Promise<AttemptPage[]> } | undefined;
	return async (id: string) => {
		if (!batch || batch.ids.size >= CLI_ATTEMPT_BATCH_SIZE) {
			const ids = new Set<string>();
			const pages = setImmediate().then(() =>
				queue(async () => {
					if (batch?.ids === ids) batch = undefined;
					const result = await read({ workItemIds: [...ids], limit });
					if (!result.pages) throw new Error("Missing batched Attempt pages");
					return result.pages;
				}),
			);
			batch = { ids, pages };
		}
		batch.ids.add(id);
		const page = (await batch.pages).find((row) => row.workItemId === id);
		if (!page) throw new Error(`Missing Attempt page for ${id}`);
		return page.data;
	};
}
