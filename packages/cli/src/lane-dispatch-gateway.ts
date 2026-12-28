import { shareRunnerPolicyRead } from "./runner-policy-flight";
import type { RunnerLog } from "./runner-log";
import {
	CLI_ATTEMPT_BATCH_SIZE,
	type ListWorkAttemptCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { type WorkItemReadinessProjectionSchema } from "@tedix/api-contract/schemas/work-factory-projections";
import * as z from "zod";
import { randomUUID } from "node:crypto";
import { UUID_RE } from "./work-identity";
import { readBudgetMs, retryRead } from "./read-retry";
import { SETTLE_SEND_BUDGET_MS } from "./shared";
import {
	pollProjection,
	type DispatchItem,
	type PollWorkReads,
	type QueueReadiness,
} from "./lane-dispatch-projection";
import {
	requestedRun,
	type serialCalls,
	READ_BUDGET_MS,
} from "./lane-dispatch-calls";
import type { RunnerDeps } from "./runner-deps";
import { RUNNER_CREDENTIAL_EXCHANGE_MS } from "./external-agent-session-exchange";

export type DispatcherCall = ReturnType<typeof createDispatcherCall>;

export function createDispatcherCall({
	scope,
	ownerEnv,
	deps,
	running,
	queue,
	cooldownUntil,
	notePassProgress,
	log,
}: {
	scope: string[];
	ownerEnv: NodeJS.ProcessEnv;
	deps: Pick<RunnerDeps, "cli">;
	running: ReadonlyMap<string, Promise<void>>;
	queue: ReturnType<typeof serialCalls>;
	cooldownUntil: () => number;
	notePassProgress: () => void;
	log: RunnerLog["log"];
}) {
	return function call<T = unknown>(
		args: string[],
		session?: string,
		executorKey?: string,
		beforeSend?: () => void,
	): Promise<T> {
		const env: NodeJS.ProcessEnv = {
			...ownerEnv,
			TEDIX_CLI_COMPONENT: "dispatcher",
			...(session ? { TEDIX_AGENT_SESSION: session } : {}),
			...(executorKey ? { TEDIX_EXTERNAL_AGENT: executorKey } : {}),
		};
		// Explicit MCP credentials outrank the agent selector in resolveAuth.
		// Attempt calls must use the admitted executor, never an owner's override.
		if (executorKey) {
			delete env.TEDIX_MCP_BEARER_TOKEN;
			delete env.TEDIX_MCP_API_KEY;
		}
		const projection = args[0] === "work" && args[1]?.endsWith("-projection");
		const workItemId =
			args[0] === "work" && UUID_RE.test(args[2] ?? "") ? args[2] : undefined;
		const readOperation = `${args[0]}.${projection ? args[1]!.slice(0, -"-projection".length) : args[1]}`;
		const writeBudget =
			readOperation === "agent.start"
				? // Allow a prior registration to finish its cooldown and this one to exchange.
					2 * RUNNER_CREDENTIAL_EXCHANGE_MS + 5_000
				: readOperation === "work.start"
					? readBudgetMs(READ_BUDGET_MS, running.size)
					: readOperation === "work.settle"
						? READ_BUDGET_MS + SETTLE_SEND_BUDGET_MS
						: undefined;
		const invoke = (input: string[], timeoutMs?: number) => {
			beforeSend?.();
			const send = () =>
				deps.cli<T>(
					[...scope, ...input],
					env,
					undefined,
					cooldownUntil,
					timeoutMs,
					(record) => log("read-phases", workItemId, JSON.stringify(record)),
				);
			return input[0] === "work" &&
				input[1] === "runner-policy-get" &&
				!requestedRun.getStore()?.direct &&
				!beforeSend
				? shareRunnerPolicyRead(scope, input, env, send)
				: send();
		};
		// Reads that change nothing are tried again within one shared budget.
		const safe =
			(args[0] === "work" &&
				[
					"readiness",
					"readiness-projection",
					"get",
					"attempts",
					"attempts-projection",
					"runner-rules",
					"runner-rules-skill",
				].includes(args[1] ?? "")) ||
			(args[0] === "skill" && args[1] === "show");
		if (safe) {
			env.TEDIX_DISPATCH_CALL_ID = randomUUID();
			env.TEDIX_DISPATCH_OPERATION = readOperation;
			env.TEDIX_DISPATCH_QUEUED_AT = String(Date.now());
		}
		notePassProgress();
		const operation = () =>
			safe
				? retryRead((timeoutMs) => invoke(args, timeoutMs), {
						operation: readOperation,
						budgetMs: readBudgetMs(READ_BUDGET_MS, running.size),
						attemptMs: READ_BUDGET_MS / 3,
						log: (line) => {
							const event = JSON.parse(line);
							line = JSON.stringify({
								...event,
								callId: env.TEDIX_DISPATCH_CALL_ID,
								...(projection ? { projection: true } : {}),
							});
							if (args[0] === "work" && !args[1]?.startsWith("runner-rules")) {
								if (
									event.event === "read-failed" ||
									(event.event === "read-succeeded" &&
										(event.attempt > 1 ||
											event.elapsedMs >= event.budgetMs / 2))
								)
									log("read-budget", workItemId, line);
							} else if (!/"event":"read-(budget|succeeded)"/.test(line))
								log("read-budget", undefined, line);
						},
					})
				: invoke(args, writeBudget);
		const queuedAt = Date.now();
		const result = requestedRun.getStore()?.direct
			? operation()
			: queue(
					() => {
						const waitMs = Date.now() - queuedAt;
						if (waitMs > 1000)
							log(
								"call-queue-wait",
								undefined,
								JSON.stringify({
									operation: readOperation,
									waitMs,
								}),
							);
						return operation();
					},
					args[0] === "work" && ["settle", "complete"].includes(args[1] ?? ""),
				);
		return result.finally(notePassProgress);
	};
}

export async function readReadinessProjection(
	call: DispatcherCall,
	workItemIds: string[],
) {
	const { data } = await call<{
		data: Array<z.infer<typeof WorkItemReadinessProjectionSchema>>;
	}>([
		"work",
		"readiness-projection",
		"--input",
		JSON.stringify({ workItemIds, limit: workItemIds.length }),
	]);
	return data;
}

export function pollWorkReads(
	items: ReadonlyMap<string, DispatchItem>,
	call: DispatcherCall,
	onReadiness: (item: DispatchItem, readiness: QueueReadiness) => void,
): PollWorkReads {
	const ids = [...items.keys()];
	const attempts = pollProjection(
		ids,
		CLI_ATTEMPT_BATCH_SIZE,
		async (workItemIds) => {
			const { pages } = await call<
				z.infer<typeof ListWorkAttemptCliProjectionResultSchema>
			>([
				"work",
				"attempts-projection",
				"--input",
				JSON.stringify({ workItemIds }),
			]);
			if (!pages) throw new Error("Missing batched Attempt pages");
			return new Map(pages.map((page) => [page.workItemId, page]));
		},
	);
	const readiness = pollProjection(ids, 50, async (workItemIds) => {
		const data = await readReadinessProjection(call, workItemIds);
		for (const row of data) {
			const item = items.get(row.workItem.id);
			if (item && item.version === row.workItem.version)
				onReadiness(item, row.readiness);
		}
		return new Map(data.map((row) => [row.workItem.id, row]));
	});
	return {
		attempts,
		readiness: async (item) => {
			const row = await readiness(item.id);
			if (row.workItem.version !== item.version)
				throw new Error("Work changed during the readiness poll");
			return row.readiness;
		},
	};
}
