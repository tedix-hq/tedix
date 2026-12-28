import { sharedPlanProbe } from "./shared-plan-probe";
import { agentTraits } from "./agent-traits";
import {
	freshPlanReading,
	readFileBudgetSnapshot,
	runnerPlanUsage,
} from "./lane-budget-signals";
import { readNativePlanLimits } from "./native-plan-limits";
import type { T3Status } from "./t3";
import { laneCommand } from "./lane-command";
import { laneChildEnv } from "./lane-child-env";
import {
	policyExecutors,
	type LocalExecutor,
	type RoutingPolicy,
} from "./lane-routing";
import type { BudgetSnapshot, ExecutorBudgets } from "./scheduler-budget";

export {
	freshPlanReading,
	recordExecutorUsageSignal,
	runnerPlanUsage,
} from "./lane-budget-signals";

/** What each tool does and does not expose, in plain words. */
const USAGE_EXPOSURE: Partial<
	Record<LocalExecutor, (policy: RoutingPolicy) => string>
> = {
	codex: () =>
		"Codex plan usage is unavailable from app-server and session records.",
	"claude-code": () =>
		"Claude Code plan usage is unavailable from recent session records.",
	t3: () =>
		"The T3 runner reports quota per provider instance through its local server.",
	opencode: (policy) => {
		const provider = policy.opencodeModel?.split("/")[0];
		return `OpenCode plan usage is unavailable${provider ? `; the configured model runs on ${provider}` : ""} — cost comes from opencode stats.`;
	},
	antigravity: () => "Antigravity plan usage is unavailable from agy.",
	cursor: () =>
		"Cursor agent exposes no plan quota; usage is billed to the Cursor account.",
	devin: () =>
		"Devin CLI exposes usage only inside a session (`/usage`); there is no scriptable account read.",
	tedi: () => "Tedi exposes no plan quota.",
};

/** Prefer a fresh host reading, then the provider's own read-only API. */
export async function readExecutorBudgets(
	policy: RoutingPolicy,
	env = process.env,
	executors = policyExecutors(policy),
	probeHost?: () => Promise<T3Status>,
	refreshHostQuota = false,
): Promise<ExecutorBudgets> {
	const host = executors.some((executor) => agentTraits(executor).planLimits)
		? await probeHost?.().catch(() => undefined)
		: undefined;
	const entries = await Promise.all(
		executors.map(async (executor) => {
			const reader = agentTraits(executor).planLimits;
			const cost =
				reader?.probe === "opencode-server"
					? sharedPlanProbe("opencode-stats", env, () => openCodeDailyCost(env))
					: undefined;
			let hostQuota: BudgetSnapshot | undefined;
			if (reader) {
				const providers = host?.providers.filter(
					(provider) =>
						provider.available &&
						(provider.driver ?? provider.id) === reader.driver,
				);
				// Several T3 profiles can use the same driver. A standalone lane cannot
				// infer which of those accounts pays for its turns.
				const provider = providers?.length === 1 ? providers[0] : undefined;
				const fresh = (reading: BudgetSnapshot | undefined) => {
					const now = Date.now();
					return (
						freshPlanReading(reading, now, policy.signalMaxAgeMs) &&
						reading.observedAt <= now
					);
				};
				let quota = provider?.quota?.("");
				if (
					(refreshHostQuota || (quota && !fresh(quota))) &&
					provider?.refreshQuota
				)
					quota = await provider.refreshQuota("").catch(() => undefined);
				if (quota && fresh(quota)) {
					const nativePlanUsage =
						!refreshHostQuota &&
						reader.backupCredits &&
						reader.probe &&
						!quota.credits
							? runnerPlanUsage(
									await readNativePlanLimits(
										reader.probe,
										env,
										refreshHostQuota,
									),
								)
							: undefined;
					if (
						refreshHostQuota ||
						!reader.transcript ||
						nativePlanUsage ||
						quota.credits ||
						(!reader.backupCredits &&
							quota.windows?.some((window) => window.name === "5-hour"))
					)
						return [
							executor,
							{ ...quota, nativePlanUsage, estimatedCostUsd: await cost },
						] as const;
					hostQuota = quota;
				}
				const native =
					!hostQuota && reader.probe
						? await readNativePlanLimits(reader.probe, env, refreshHostQuota)
						: undefined;
				if (native)
					return [
						executor,
						{ ...native, estimatedCostUsd: await cost },
					] as const;
			}
			let best = readFileBudgetSnapshot(
				executor,
				reader?.transcript,
				policy.budgetFiles[executor] ?? [],
				env,
			);
			const estimatedCostUsd = await cost;
			if (hostQuota) {
				const nativePlanUsage =
					best.credits ||
					best.windows?.some((window) => window.name === "5-hour")
						? runnerPlanUsage(best)
						: undefined;
				return [
					executor,
					{ ...hostQuota, nativePlanUsage, estimatedCostUsd },
				] as const;
			}
			if (estimatedCostUsd !== undefined)
				best = { ...best, estimatedCostUsd, source: "native" };
			if (!best.plan && !best.windows?.length && !best.credits)
				best.note =
					USAGE_EXPOSURE[executor]?.(policy) ??
					"No usage reading is available for this tool.";
			return [executor, best] as const;
		}),
	);
	return Object.fromEntries(entries);
}

async function openCodeDailyCost(env: NodeJS.ProcessEnv) {
	const stats = await laneCommand("opencode", ["stats", "--days", "1"], {
		env: { ...laneChildEnv(env), OPENCODE_DISABLE_AUTOUPDATE: "true" },
		timeout: 5000,
		killSignal: "SIGKILL",
		maxBuffer: 128 * 1024,
	});
	const cost =
		stats.status === 0
			? stats.stdout.match(/Total Cost\s*[^\d]*\$([\d.]+)/i)
			: undefined;
	return cost ? Number(cost[1]) : undefined;
}

/** Share machine budget probes between dispatch passes for one minute. */
export function cachedExecutorBudgets(
	read = readExecutorBudgets,
	now = Date.now,
) {
	let cached:
		| {
				policy: RoutingPolicy;
				env: NodeJS.ProcessEnv | undefined;
				at: number;
				result: Promise<ExecutorBudgets>;
		  }
		| undefined;
	return (policy: RoutingPolicy, env?: NodeJS.ProcessEnv) => {
		if (
			cached?.policy === policy &&
			cached.env === env &&
			now() - cached.at < 60_000
		)
			return cached.result;
		const result = read(policy, env);
		cached = { policy, env, at: now(), result };
		result.catch(() => {
			if (cached?.result === result) cached = undefined;
		});
		return result;
	};
}
