import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { Receipt } from "./lane-receipts";
import {
	PROVIDER_AUTH_FAILURE_NOTE,
	PROVIDER_PERMISSION_FAILURE_NOTE,
	type LocalExecutor,
} from "./lane-routing";
import { evictedLaneRef } from "./lane-worktree-eviction";
import { machineToolsIdentity } from "./machine-tools-identity";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";
import type { RunnerOffers } from "./runner-offers";
import { executorBackoff } from "./scheduler-backoff";
import type { ExecutorBudgets } from "./scheduler-budget";

export function readBudgets(directory: string): ExecutorBudgets {
	const path = join(directory, "budgets.state");
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
}

export function saveBudgets(host: {
	directory: string;
	budgets: ExecutorBudgets;
	offers: Pick<RunnerOffers, "reportProviderAllowances">;
}) {
	const path = join(host.directory, "budgets.state");
	writeFileSync(`${path}.tmp`, JSON.stringify(host.budgets), { mode: 0o600 });
	renameSync(`${path}.tmp`, path);
	host.offers.reportProviderAllowances();
}

type BackoffHost = {
	budgets: ExecutorBudgets;
	saveBudgets: () => void;
	log: RunnerLog["log"];
};

export function recordLimit(
	host: BackoffHost,
	executor: LocalExecutor,
	message: string,
	backoffKind?: "preparation" | "auth",
	hostProvider?: string,
	limitMessages?: string[],
) {
	const budget = host.budgets[executor];
	const next = executorBackoff(
		message,
		hostProvider ? budget?.providerBackoffs?.[hostProvider] : budget,
		Date.now(),
		backoffKind,
		limitMessages?.some((marker) =>
			message.toLowerCase().includes(marker.toLowerCase()),
		),
	);
	if (next) {
		host.budgets[executor] = hostProvider
			? {
					observedAt: Date.now(),
					source: "native",
					...budget,
					providerBackoffs: {
						...budget?.providerBackoffs,
						[hostProvider]: next,
					},
				}
			: next;
		host.saveBudgets();
		host.log(
			"executor-backoff",
			undefined,
			`${executor}${hostProvider ? "/" + hostProvider : ""} until ${new Date(next.backoffUntil!).toISOString()}`,
		);
	}
	return Boolean(next);
}

export function recordTurnRefusal(
	host: BackoffHost,
	executor: LocalExecutor,
	message: string,
	providerFailure?: string,
	hostProvider?: string,
	limitMessages?: string[],
) {
	const auth = providerFailure === PROVIDER_AUTH_FAILURE_NOTE;
	const setup = providerFailure?.startsWith(PROVIDER_PERMISSION_FAILURE_NOTE);
	const limited = recordLimit(
		host,
		executor,
		message,
		providerFailure ? (auth ? "auth" : "preparation") : undefined,
		hostProvider,
		limitMessages,
	);
	if (setup) return "provider_setup";
	if (providerFailure) return auth ? "provider_auth" : "provider_route";
	if (limited) return "provider_quota";
}

export function reportThroughput(
	host: {
		events: Pick<RunnerLog, "reportThroughput">;
		ownerEnv: NodeJS.ProcessEnv;
		deps: Pick<RunnerDeps, "darkWake">;
	},
	signal: AbortSignal,
) {
	host.events.reportThroughput(
		signal,
		machineToolsIdentity(host.ownerEnv).machineName,
		host.deps.darkWake,
	);
}

export async function recordUnpushedCommits(
	host: {
		deps: Pick<RunnerDeps, "unpushedCommits">;
		options: { repo: string };
		path: (item: Pick<DispatchItem, "id" | "version">) => string;
		save: (path: string, receipt: Receipt) => void;
		call: DispatcherCall;
		log: RunnerLog["log"];
	},
	receipt: Receipt,
) {
	// Any kind of task can commit: a documentation task that could not push
	// left its commit in a checkout nothing had on record.
	if (!receipt.repo || receipt.repoFree) return;
	try {
		const commits = await host.deps.unpushedCommits(receipt.repo);
		receipt.unpushedCommits = commits;
		const path = host.path({ id: receipt.itemId, version: receipt.version });
		host.save(path, receipt);
		const signature = JSON.stringify([receipt.repo, commits]);
		if (!commits.length || receipt.unpushedCommented === signature) return;
		const ref = evictedLaneRef(receipt.repo);
		const fetchArgs = [receipt.sourceRepo ?? host.options.repo, ref]
			.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`)
			.join(" ");
		await host.call(
			[
				"work",
				"comment",
				receipt.itemId,
				`Unpushed commits retained for Attempt ${receipt.attemptId}: ${commits.join(", ")}. Checkout: ${receipt.repo}. If the runner removes the checkout while it still holds these commits, it saves them in the dispatcher's source repository at ${ref}. To fetch them:\n\n\`\`\`sh\ngit fetch ${fetchArgs}\n\`\`\``,
			],
			receipt.session,
			receipt.executorKey,
		);
		receipt.unpushedCommented = signature;
		host.save(path, receipt);
	} catch (error) {
		host.log("unpushed-record-deferred", receipt.itemId, String(error));
	}
}
