import { agentTraits } from "./agent-traits";
import {
	policyExecutors,
	type LocalExecutor,
	type ExecutorAvailability,
} from "./lane-routing";
import { loadT3 } from "./t3";
import { AgentRuntime } from "./agent-runtime";
import { recordT3Name, recordT3Problem } from "./dispatcher-health-record";
import { type Receipt } from "./lane-receipts";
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

export async function stopExpiredT3(row: Receipt): Promise<boolean> {
	const threadId = row.session?.startsWith("t3:")
		? row.session.slice("t3:".length)
		: undefined;
	if (!threadId || !row.t3Turn) return false;
	try {
		const runtime = new AgentRuntime(await loadT3());
		const session = await runtime.attachSession(threadId);
		try {
			if (await session.isIdle?.()) return true;
			const { marker, runId } = row.t3Turn;
			if (
				(await runtime.read(() => session.recover(marker, runId))) ===
				"delivered"
			)
				await runtime.interrupt(session);
		} finally {
			await session.close();
		}
	} catch {}
	return false;
}
