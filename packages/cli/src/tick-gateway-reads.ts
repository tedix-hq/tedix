import { configuredExecutor } from "@tedix/api-contract/schemas/runner-routing";
import { agentTraits } from "./agent-traits";
import { peerDispatcherIdentityApprovals } from "./dispatcher-health-source";
import { type FleetRunner, observeUnavailableRunners } from "./lane-idle";
import { policyExecutors } from "./lane-routing";
import { errorMessageText } from "./lane-step-text";
import { nearLimitFor } from "./scheduler-pacing";
import { withPreviousUsage } from "./scheduler-usage";
import type { tickGatewayHost } from "./runner-tick";

/**
 * The machine-wide gateway queueing and reads that start a runner pass:
 * rules, routing, peer identity approvals, runner health and each
 * executor's availability and budget. False when the gateway cooldown
 * defers the pass.
 */
export async function readGatewayState(
	host: ReturnType<typeof tickGatewayHost>,
): Promise<boolean> {
	// A read started now only queues behind the machine-wide gateway
	// cooldown, and each queued read joins the burst that renews it.
	const cooldownUntil = host.cooldownUntil();
	if (cooldownUntil > Date.now()) {
		host.log(
			"deferred",
			undefined,
			`Gateway rate limit for this login until ${new Date(cooldownUntil).toISOString()}`,
		);
		return false;
	}
	await host.rules.declare();
	await host.routing.checkPolicy(host.ownerEnv);
	host.events.idleItems.clear();
	host.peerIdentityApprovals = peerDispatcherIdentityApprovals(
		host.directory,
		host.options.scope,
	);
	await host.resumeIdentityApprovals();
	if (Date.now() - host.healthCheckedAt >= 60_000) {
		host.health = host.deps.health(host.ownerEnv);
		host.healthCheckedAt = Date.now();
		const fleet = await readFleetRunners(host);
		host.unavailable = observeUnavailableRunners(
			host.health,
			host.unavailable,
			{
				workspace:
					host.options.scope[host.options.scope.indexOf("--workspace") + 1]!,
				organization:
					host.options.scope[host.options.scope.indexOf("--organization") + 1]!,
			},
			Date.now(),
			// This runner is serving, whether or not its report has arrived.
			policyExecutors(host.policy).filter(
				(executor) => executor !== host.options.executor,
			),
			fleet,
		);
	}
	const observed = await host.deps.budgets(host.policy, host.ownerEnv);
	const executors = policyExecutors(host.policy);
	const results = await Promise.allSettled(
		executors.map(async (executor) => {
			const definition = configuredExecutor(host.policy, executor);
			const traits = agentTraits(executor);
			let probe =
				traits.probeKind === "hosted"
					? await host.t3Availability(executor)
					: traits.probeKind === "remote-workspace"
						? host.offers.tediStatus()
						: definition
							? await host.configuredProbes(definition.command[0])
							: await host.deps.available(executor);
			const slow = probe.slow ?? (probe.transient ? probe.reason : undefined);
			if (!slow) host.slowProbes.delete(executor);
			else if (!host.slowProbes.has(executor)) {
				host.slowProbes.add(executor);
				host.log("executor-probe-slow", undefined, slow);
			}
			if (
				traits.requiresSandboxStatusCheck &&
				probe.available &&
				(host.options.executor === executor ||
					host.options.executor === "any-local")
			) {
				const status = await host.devinStatus();
				if (!status.available)
					probe = { available: false, reason: status.reason };
			}
			// Discovered models are offered, and preflighted, like configured ones.
			if (traits.modelCatalog && probe.available)
				await host.routing.readModelCatalog(executor);
			if (
				host.options.executor === executor ||
				host.options.executor === "any-local"
			) {
				probe = await host.offers.checkPreflight(executor, probe);
			}
			host.availability[executor] = probe;
			const prior = host.budgets[executor];
			const observedUsage = observed[executor];
			const reading =
				observedUsage &&
				(observedUsage.previousUsage
					? observedUsage
					: withPreviousUsage(observedUsage, prior));
			const nearLimit = nearLimitFor(host.policy, executor);
			// A fresh native reading still above the near-limit disproves a
			// recorded limit backoff: the window was not spent after all.
			// Setup and sign-in waits are not quota findings and stay.
			const quotaDisproved =
				prior?.backoffUntil !== undefined &&
				prior.backoffKind === undefined &&
				reading?.source === "native" &&
				Date.now() - reading.observedAt <= host.policy.signalMaxAgeMs &&
				(reading.remainingPercent ?? 0) > nearLimit;
			host.budgets[executor] = {
				...reading!,
				subscriptionUse: probe.available
					? host.offers.weeklySubscriptionUse(
							executor,
							traits.subscriptionUsageLedger,
							reading,
						)
					: undefined,
				...(prior?.providerBackoffs
					? { providerBackoffs: prior.providerBackoffs }
					: {}),
				...(prior?.backoffUntil !== undefined && !quotaDisproved
					? {
							backoffUntil: prior.backoffUntil,
							backoffStartedAt: prior.backoffStartedAt,
							consecutiveLimits: prior.consecutiveLimits,
							backoffKind: prior.backoffKind,
						}
					: {}),
			};
			if (quotaDisproved)
				host.log(
					"executor-backoff-cleared",
					undefined,
					`${executor}: fresh reading shows ${reading!.remainingPercent}% remaining, above the ${nearLimit}% near-limit; recorded limit backoff cleared`,
				);
		}),
	);
	for (const [index, result] of results.entries()) {
		if (result.status === "fulfilled") continue;
		const executor = executors[index]!;
		const detail = errorMessageText(result.reason);
		const reason = detail
			? `Agent check failed: ${detail}`
			: "Agent check failed";
		host.availability[executor] = { available: false, reason };
		host.log("executor-probe-failed", undefined, `${executor}: ${reason}`);
	}
	host.saveBudgets();
	return true;
}

/**
 * Every runner the organization reports, on any machine. Undefined when the
 * reports cannot be read or none exist, so only this machine's runners count.
 */
async function readFleetRunners(
	host: ReturnType<typeof tickGatewayHost>,
): Promise<FleetRunner[] | undefined> {
	try {
		const reports = await host.call<{ data?: FleetRunner[] }>([
			"work",
			"runner-health-list",
			"--input",
			"{}",
		]);
		return reports?.data?.length ? reports.data : undefined;
	} catch (error) {
		host.log("runner-health-unavailable", undefined, String(error));
		return undefined;
	}
}
