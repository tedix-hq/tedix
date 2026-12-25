import { agentTraits } from "./agent-traits";
import {
	policyExecutors,
	type LocalExecutor,
	type ExecutorAvailability,
} from "./lane-routing";
import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import { recordT3Name, recordT3Problem } from "./dispatcher-health-record";
import { type Receipt } from "./lane-receipts";
import {
	liveCheckout,
	recordLiveCheckout,
	releaseLiveCheckout,
} from "./runner-live-checkouts";
import type { WorkRunner } from "./work-runner";

type AvailabilityHost = Pick<
	WorkRunner,
	| "deps"
	| "devinProbe"
	| "directory"
	| "offers"
	| "options"
	| "pendingDevinProbe"
	| "policy"
	| "routing"
>;

export async function devinStatus(runner: AvailabilityHost) {
	const cached = runner.devinProbe;
	if (
		cached &&
		Date.now() - cached.at < (cached.result.available ? 60_000 : 30_000)
	)
		return cached.result;
	if (runner.pendingDevinProbe) return runner.pendingDevinProbe;
	const pending = Promise.resolve(runner.deps.devinAvailability()).then(
		(result) => {
			runner.devinProbe = { at: Date.now(), result };
			return result;
		},
	);
	runner.pendingDevinProbe = pending;
	try {
		return await pending;
	} finally {
		runner.pendingDevinProbe = undefined;
	}
}

export async function t3Availability(
	runner: AvailabilityHost,
	executor: LocalExecutor,
): Promise<ExecutorAvailability> {
	if (
		runner.options.executor !== executor &&
		!runner.policy.tools?.[executor]?.menu &&
		!runner.policy.rules.some((rule) =>
			rule.routes.some((route) => route.executor === executor),
		)
	) {
		recordT3Problem(runner.directory);
		return { available: false, reason: "No T3 routes configured" };
	}
	try {
		const t3Status = await runner.deps.t3Probe();
		recordT3Problem(runner.directory);
		recordT3Name(runner.directory, t3Status.productName);
		runner.routing.updateProviders(t3Status.providers);
		const ledgers = new Map(
			policyExecutors(runner.policy).flatMap((id) => {
				const traits = agentTraits(id);
				return traits.planLimits && traits.subscriptionUsageLedger
					? [
							[
								traits.planLimits.driver,
								traits.subscriptionUsageLedger,
							] as const,
						]
					: [];
			}),
		);
		return {
			available: true,
			t3: {
				...t3Status,
				providers: t3Status.providers.map((provider) => {
					const driver = provider.driver ?? provider.id;
					const ledger = ledgers.get(driver);
					if (
						!ledger ||
						!provider.available ||
						!provider.quota ||
						t3Status.providers.some(
							(other) =>
								other !== provider && (other.driver ?? other.id) === driver,
						)
					)
						return provider;
					const use = runner.offers.weeklySubscriptionUse(
						`host:${provider.id}`,
						ledger,
						provider.quota(""),
					);
					if (!use) return provider;
					return {
						...provider,
						quota: (model: string) => {
							const quota = provider.quota?.(model);
							return quota && { ...quota, subscriptionUse: use };
						},
					};
				}),
			},
		};
	} catch (error) {
		const reason = String(error);
		if (
			runner.options.executor === executor ||
			runner.options.executor === "any-local"
		)
			recordT3Problem(runner.directory, reason.slice(0, 500));
		return { available: false, preflightFailed: true, reason };
	}
}

/**
 * Whether the retained turn can no longer act for its Attempt. True does not
 * always free its checkout: an abandoned turn, or a later turn recorded in
 * `liveCheckouts`, may still use it.
 */
export async function stopRetainedT3(
	runner: WorkRunner,
	row: Receipt,
	{ attemptLive = false } = {},
): Promise<boolean> {
	const threadId = row.session?.startsWith("t3:")
		? row.session.slice("t3:".length)
		: undefined;
	const turn = row.t3Turn;
	if (!threadId || !turn) return false;
	if (turn.abandoned) return true;
	const result = await runner.deps
		.t3StopRetainedTurn(threadId, turn)
		.catch(() => undefined);
	const live = liveCheckout(row);
	if (result?.status === "stopped") {
		if (live) releaseLiveCheckout(runner, row, live);
		return true;
	}
	if (result?.status === "superseded") {
		if (!live) recordLiveCheckout(runner, row, result);
		if (attemptLive) return false;
		runner.leases.withdrawPush(row);
		return true;
	}
	// The later turn was seen before; a failed read does not end it.
	if (live) return !attemptLive;
	if (!result) return false;
	const path = runner.path({ id: row.itemId, version: row.version });
	if (result.status === "pending") {
		if (turn.stopCheck !== result.check) {
			turn.stopCheck = result.check;
			runner.save(path, row);
		}
		return false;
	}
	const provider = t3ProviderKey(result.provider, result.model);
	const detail = `T3 thread ${threadId}, run ${result.runId} (${provider}) did not stop after interrupt and showed no activity for five minutes. The runner is treating the turn as stopped and will use a separate checkout for any retry.`;
	runner.recordLimit("t3", "retry-after: 900", "preparation", provider);
	runner.leases.withdrawPush(row);
	turn.abandoned = true;
	delete turn.stopCheck;
	if (!row.held) row.note = detail;
	runner.save(path, row);
	runner.log("t3-turn-abandoned", row.itemId, detail);
	void runner
		.call([
			"work",
			"comment",
			row.itemId,
			"--idempotency-key",
			`t3-turn-abandoned:${row.attemptId ?? threadId}`,
			"--body",
			detail,
		])
		.catch((error) =>
			runner.log("t3-turn-abandoned-note-failed", row.itemId, String(error)),
		);
	return true;
}
