import { routeOffer } from "./lane-route-pool";
import { agentTraits } from "./agent-traits";
import {
	type RunnerModelChoice,
	runnerCapabilitiesSchema,
} from "@tedix/api-contract/schemas/runner-routing";
import {
	AgentRunDesktopTargetSchema,
	linkedDesktopCapability,
} from "@tedix/api-contract/schemas/work-agent-runs";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { t3ProviderKey } from "@tedix/api-contract/utils/routing-route";
import { hostedAgentAdapters } from "./t3";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { basename, dirname } from "node:path";
import type { ReportedProviderStatus } from "@tedix/api-contract/schemas/dispatcher-health";
import { runnerPlanUsage } from "./lane-budget";
import { estimateWeeklySubscriptionUse } from "./lane-attempt-pricing";
import {
	executorName,
	policyExecutors,
	type LocalExecutor,
	type ExecutorAvailability,
	LocalExecutorPreflightError,
} from "./lane-routing";
import type { LocalModelServers } from "./local-model-placement";
import { routeLocalWork } from "./scheduler-placement";
import {
	weeklyPace,
	freshWeeklySubscriptionUse,
	routingPolicyForOwner,
} from "./scheduler-pacing";
import { startupCreditKey } from "./scheduler-startup-credits";
import type { BudgetSnapshot } from "./scheduler-budget";
import { probeTediLane } from "./lane-executor-probe";
import { configuredLocalServers } from "./local-model-servers";
import { machineToolsIdentity } from "./machine-tools-identity";
import { machineDevicesPath } from "./machine-device";
import { machineToolsPaused } from "./machine-tools-audit";
import { recordDispatcherProviders } from "./dispatcher-health-record";
import { readToolLoad, recordToolPick, type ToolLoad } from "./lane-tool-load";
import { localRouteBackoffs } from "./lane-route-health";
import { type Receipt, receiptCostMicros } from "./lane-receipts";
import {
	routingLabels,
	requiredRepository,
	assignedExecutor,
	keepsItsTool,
} from "./lane-dispatch-assignment";
import { failedRoute } from "./lane-dispatch-attempts";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { WorkRunner } from "./work-runner";

export class RunnerOffers {
	constructor(private readonly host: ReturnType<WorkRunner["offersHost"]>) {}

	reviewExcludedLane(item: DispatchItem) {
		const lane = this.host.reviewExcludedLane(item);
		return typeof lane === "string" && lane !== "any-local" ? lane : undefined;
	}

	private localModelServers: ReportedProviderStatus[] = [];

	private localModelServersAt = 0;

	private weeklySubscriptionReads = new Map<
		string,
		{
			startedAt: number;
			plan: BudgetSnapshot["plan"];
			use?: BudgetSnapshot["subscriptionUse"];
		}
	>();

	private creditDailySpendUsd = new Map<string, number>();

	/** The offer real picks use; shadow mode runs on the rules. */
	liveOffer(policy = this.host.policy): "rules" | "all" {
		return routeOffer(policy) === "all" ? "all" : "rules";
	}

	route(
		item: DispatchItem,
		executor = String(assignedExecutor(item)),
		policy = this.host.policy,
		options?: {
			stick?: boolean;
			modelChoice?: RunnerModelChoice;
			paceFallbackMenu?: readonly RunnerModelChoice[];
			retry?: ReturnType<typeof failedRoute>;
			load?: Record<LocalExecutor, ToolLoad>;
			offer?: "rules" | "all";
			resuming?: boolean;
		},
	) {
		const metadata = item.metadata ?? {};
		const block = metadata.runBlock;
		const capabilityBlock =
			isRecord(block) &&
			block.kind === "capability" &&
			block.version === item.version
				? block
				: undefined;
		const capabilities = Array.isArray(metadata.runnerCapabilities)
			? metadata.runnerCapabilities.filter(
					(capability): capability is string => typeof capability === "string",
				)
			: [];
		// Send the full offer so the API can explain refusals. Check again
		// when launching a saved pick or running without a placement request.
		if (!options?.offer && metadata.requiredCapabilities !== undefined)
			capabilities.push(
				...runnerCapabilitiesSchema.parse(metadata.requiredCapabilities),
			);
		if (typeof capabilityBlock?.capability === "string")
			capabilities.push(capabilityBlock.capability);
		const excludedExecutors = Array.isArray(capabilityBlock?.excludedExecutors)
			? capabilityBlock.excludedExecutors.filter(
					(excluded): excluded is string => typeof excluded === "string",
				)
			: undefined;
		const load = options?.load ?? this.toolLoad(Date.now());
		const availability = { ...this.host.availability };
		const machine = machineToolsIdentity(this.host.ownerEnv);
		let linkedDesktopId: string | undefined;
		if (metadata.localDesktop !== undefined) {
			const desktop = AgentRunDesktopTargetSchema.safeParse(
				metadata.localDesktop,
			).data;
			if (
				!desktop ||
				process.platform !== "darwin" ||
				desktop.deviceId !== machine.deviceId ||
				!machine.write ||
				this.host.organizationPolicy?.policy.machineWriteMode === "off" ||
				machineToolsPaused(dirname(machineDevicesPath(this.host.ownerEnv)))
			)
				throw new LocalExecutorPreflightError(
					"Local desktop Work requires its linked Mac with machine writes on and machine tools resumed.",
				);
			linkedDesktopId = desktop.deviceId;
			capabilities.push(
				desktop.capability,
				linkedDesktopCapability(linkedDesktopId),
			);
		}
		if (!options?.stick) {
			for (const executor of policyExecutors(policy)) {
				const reason = this.host.identityApproval(executor);
				if (reason) availability[executor] = { available: false, reason };
			}
		}
		return routeLocalWork(
			{
				executor,
				id: item.id,
				required: laneDispatchModelRequirement(metadata.laneDispatch),
				tags: Array.isArray(metadata.tags)
					? metadata.tags.filter(
							(tag): tag is string => typeof tag === "string",
						)
					: [],
				size: typeof metadata.size === "string" ? metadata.size : undefined,
				...routingLabels(item),
				deadline: item.deadline ?? item.dueDate ?? undefined,
				capabilities,
				// Before claiming Auto, match the route's declared capabilities.
				// Already-assigned Work uses the principal's server-side grants.
				requiredCapabilities:
					assignedExecutor(item) === "any-local"
						? item.requiredCapabilities
						: undefined,
				excludedExecutors,
				machine: machine.machineName,
				linkedDesktopId,
				requiresBrowser: item.workKind === "browser",
				requiresRepository:
					Boolean(requiredRepository(item)) ||
					((item.workKind !== "research" ||
						metadata.requiresRepository !== false) &&
						this.host.deps.hasRepository(this.host.options.repo)),
				keepsTool: keepsItsTool(item),
			},
			routingPolicyForOwner(
				policy,
				item.accountableOwnerType === "user" ? item.accountableOwnerId : null,
			),
			availability,
			this.host.budgets,
			Date.now(),
			{
				modelChoice: options?.modelChoice,
				paceFallbackMenu: options?.paceFallbackMenu,
				retry: options?.retry,
				preferDifferentExecutor: this.reviewExcludedLane(item),
				// Auto Work routed here without Clef keeps its rule's routes.
				offer:
					options?.offer ??
					(executor === "any-local" ? "rules" : this.liveOffer(policy)),
				attemptSamples: (executor, model) =>
					this.host.attemptQuota.get(JSON.stringify([executor, model])) ?? [],
				creditDailySpendUsd: this.creditDailySpendUsd,
				localModels: this.localModelRoutes(),
				routeBackoff: options?.resuming
					? undefined
					: (executor, model) => this.routeBackoff(item, executor, model, load),
				providerPicks: load["t3"]?.providerPicks,
				providerRecent: (executor, provider) =>
					load[executor]?.providerRecent?.[provider],
				picks:
					executor === "any-local"
						? Object.fromEntries(
								Object.entries(load).map(([id, row]) => [id, row.picks]),
							)
						: undefined,
			},
		);
	}

	routeBackoff(
		item: Pick<DispatchItem, "id">,
		executor: LocalExecutor,
		model: string | undefined,
		load?: Record<LocalExecutor, ToolLoad>,
	) {
		const hosted = hostedAgentAdapters.get(executor);
		if (hosted && model) {
			let route: ReturnType<typeof hosted.parseRoute> | undefined;
			try {
				route = hosted.parseRoute(model);
			} catch {
				// Placement reports invalid model routes.
			}
			if (route) {
				const provider = t3ProviderKey(route.provider, route.model);
				const backoffs = this.host.budgets[executor]?.providerBackoffs;
				const until = Math.max(
					backoffs?.[provider]?.backoffUntil ?? 0,
					backoffs?.[route.provider]?.backoffUntil ?? 0,
					backoffs?.[model]?.backoffUntil ?? 0,
				);
				if (until > Date.now()) {
					const reason = `${executor}/${provider}: provider backoff until ${new Date(until).toISOString()}`;
					this.host.log("route-backoff", item.id, `Skipped ${reason}`);
					return reason;
				}
			}
		}
		const byModel = load
			? load[executor]?.routeBackoffs
			: localRouteBackoffs(this.host.directory, Date.now()).get(executor);
		const backoff = byModel?.get(model ?? null);
		if (!backoff || backoff.until <= Date.now()) return;
		const reason =
			`${executor}${model ? ` / ${model}` : ""}: infrastructure backoff until ${new Date(backoff.until).toISOString()} after repeated infrastructure failures within 30 minutes` +
			(backoff.reason ? `; latest failure: ${backoff.reason}` : "");
		this.host.log("route-backoff", item.id, `Skipped ${reason}`);
		return reason;
	}

	weeklySubscriptionUse(
		key: string,
		ledger: Parameters<typeof estimateWeeklySubscriptionUse>[0] | undefined,
		reading: BudgetSnapshot | undefined,
	) {
		const now = Date.now();
		if (
			!ledger ||
			reading?.source !== "native" ||
			!reading.readingSource ||
			reading.observedAt > now ||
			now - reading.observedAt > this.host.policy.signalMaxAgeMs
		)
			return;
		const existing = this.weeklySubscriptionReads.get(key);
		const previous = existing?.plan === reading.plan ? existing : undefined;
		if (previous && now - previous.startedAt < 30 * 60_000) return previous.use;
		const sample = { startedAt: now, plan: reading.plan, use: previous?.use };
		this.weeklySubscriptionReads.set(key, sample);
		void estimateWeeklySubscriptionUse(
			ledger,
			this.host.ownerEnv,
			reading,
		).then((use) => {
			sample.use = use;
		});
		return sample.use;
	}

	refreshCreditSpend(receipts: readonly Receipt[], now: number) {
		this.creditDailySpendUsd.clear();
		if (!this.host.policy.startupCredits) return;
		const counted = new Set<string>();
		for (const receipt of receipts) {
			const executor = receipt.routing?.executor;
			const model = receipt.routing?.configuredModel;
			const finishedAt = Date.parse(receipt.telemetry?.finishedAt ?? "");
			if (
				receipt.phase !== "settled" ||
				!receipt.attemptId ||
				counted.has(receipt.attemptId) ||
				!(finishedAt > now - 86_400_000 && finishedAt <= now) ||
				typeof executor !== "string" ||
				receipt.pricing?.basis === "subscription_share"
			)
				continue;
			const key = startupCreditKey(
				executor,
				typeof model === "string" ? model : undefined,
			);
			if (!key || !Object.hasOwn(this.host.policy.startupCredits, key))
				continue;
			const costMicros = receiptCostMicros(receipt);
			if (costMicros === undefined) continue;
			const previous = this.creditDailySpendUsd.get(key) ?? 0;
			this.creditDailySpendUsd.set(key, previous + costMicros / 1_000_000);
			counted.add(receipt.attemptId);
		}
	}

	private refreshLocalModelServers() {
		if (Date.now() - this.localModelServersAt < 60_000) return;
		this.localModelServersAt = Date.now();
		void this.host.deps
			.discoverLocalModelServers(process.env)
			.then((servers) => {
				this.localModelServers = servers;
				this.recordProviderAllowances();
			})
			.catch(() => {});
	}

	/**
	 * Every model server this machine probes or the organization lists as
	 * local, whether the organization switched it on, and the models it is
	 * serving here now. Routing leaves a local model to the machine serving it.
	 */
	localModelRoutes(): LocalModelServers {
		const providers = effectiveProviders(this.host.organizationPolicy?.policy);
		const keys = new Set([
			...configuredLocalServers(process.env).map(({ id }) => `opencode/${id}`),
			...Object.entries(providers)
				.filter(([, provider]) => provider.kind === "local")
				.map(([id]) => id),
		]);
		return new Map(
			[...keys].map((key) => [
				key,
				{
					enabled: providers[key]?.enabled === true,
					models: (
						this.localModelServers.find(({ id }) => id === key)?.models ?? []
					).map(({ id }) => id),
					contexts: new Map(
						(
							this.localModelServers.find(({ id }) => id === key)?.models ?? []
						).flatMap(({ id, contextLength }) =>
							contextLength ? [[id, contextLength] as const] : [],
						),
					),
				},
			]),
		);
	}

	reportProviderAllowances() {
		try {
			this.recordProviderAllowances();
			this.refreshLocalModelServers();
		} catch {
			// A provider that cannot report telemetry can still run Work.
		}
	}

	private recordProviderAllowances() {
		const now = Date.now();
		const recent = readToolLoad(
			this.host.directory,
			now,
			true,
			policyExecutors(this.host.policy),
		);
		const reportBackoff = (
			budget?: BudgetSnapshot,
			failures?: NonNullable<ToolLoad["providerRecent"]>[string],
		) => {
			const fast =
				(failures?.fastFailureBackoffUntil ?? 0) > (budget?.backoffUntil ?? 0);
			const end = fast
				? failures?.fastFailureBackoffUntil
				: budget?.backoffUntil;
			const start = fast
				? failures?.fastFailureBackoffStartedAt
				: budget?.backoffStartedAt;
			return {
				backoffUntil: end ? new Date(end).toISOString() : null,
				backoffStartedAt: start ? new Date(start).toISOString() : undefined,
				backoffKind: end
					? fast
						? ("fast-failures" as const)
						: (budget?.backoffKind ?? ("budget" as const))
					: null,
			};
		};
		const reportSubscriptionUse = (use: BudgetSnapshot["subscriptionUse"]) =>
			use && {
				interactivePercent: use.interactivePercent,
				runnerPercent: use.runnerPercent,
			};
		const reportPace = (pace: ReturnType<typeof weeklyPace>) =>
			pace
				? {
						ahead: pace.ahead || pace.forecastAhead || pace.floorReached,
						usedPercent: Math.min(100, Math.max(0, pace.usedPercent)),
						allowedPercent: pace.allowedPercent,
						reservePercent: pace.reservePercent,
						subscriptionUse: reportSubscriptionUse(pace.subscriptionUse),
						burnPercentPerHour: pace.burnPercentPerHour,
						floorAt:
							pace.forecastAhead && pace.hoursToFloor !== undefined
								? new Date(now + pace.hoursToFloor * 3_600_000).toISOString()
								: undefined,
						resetsAt: new Date(pace.resetAt).toISOString(),
					}
				: null;
		const host = policyExecutors(this.host.policy).find(
			(executor) => agentTraits(executor).hostedMultiProvider,
		);
		const backoffs = host
			? this.host.budgets[host]?.providerBackoffs
			: undefined;
		const hosted = host
			? (this.host.availability[host]?.t3?.providers ?? [])
			: [];
		const direct = policyExecutors(this.host.policy).flatMap((executor) => {
			const availability = this.host.availability[executor];
			if (!availability || executor === host) return [];
			const id = agentTraits(executor).planLimits?.driver ?? executor;
			const budget = this.host.budgets[executor];
			const pace = weeklyPace(this.host.policy, executor, budget, now);
			const quota = runnerPlanUsage(budget);
			const window = quota?.windows
				.filter(
					(window) =>
						window.usedPercent !== undefined &&
						(!window.resetAt || window.resetAt > now),
				)
				.sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
			const failures = Object.values(
				recent[executor]?.providerRecent ?? {},
			).reduce(
				(total, sample) => ({
					attempts: total.attempts + sample.attempts,
					fastFailures: total.fastFailures + sample.fastFailures,
				}),
				{ attempts: 0, fastFailures: 0 },
			);
			return [
				{
					id,
					executor,
					name: executorName(executor, this.host.policy),
					connected: availability.available,
					allowanceLeftPercent: window
						? 100 - window.usedPercent!
						: pace
							? 100 - pace.usedPercent
							: null,
					resetsAt: window?.resetAt
						? new Date(window.resetAt).toISOString()
						: !window && pace
							? new Date(pace.resetAt).toISOString()
							: null,
					...reportBackoff(budget),
					recentFailures: failures,
					subscriptionUse: reportSubscriptionUse(
						freshWeeklySubscriptionUse(budget, now),
					),
					pace: reportPace(pace),
				},
			];
		});
		recordDispatcherProviders(this.host.directory, [
			...hosted.map((provider) => {
				const quota = provider.quota?.("");
				const window = (quota?.windows ?? [])
					.filter(
						(window) =>
							typeof window.usedPercent === "number" &&
							(!window.resetAt || window.resetAt > now),
					)
					.sort((a, b) => b.usedPercent! - a.usedPercent!)[0];
				const failures = host
					? recent[host]?.providerRecent?.[provider.id]
					: undefined;
				const pace = weeklyPace(
					this.host.policy,
					provider.id,
					quota,
					now,
					host,
				);
				return {
					id: provider.id,
					executor: host,
					name: provider.name ?? provider.id,
					connected: provider.available,
					planUsage: runnerPlanUsage(provider.planQuota?.()),
					...(provider.status ? { status: provider.status } : {}),
					...(provider.version ? { version: provider.version } : {}),
					...(provider.account ? { account: provider.account } : {}),
					...(provider.versionIssue
						? { versionIssue: provider.versionIssue }
						: {}),
					...(provider.recommendedVersion
						? { recommendedVersion: provider.recommendedVersion }
						: {}),
					allowanceLeftPercent: window
						? Math.max(0, Math.min(100, 100 - window.usedPercent!))
						: null,
					resetsAt: window?.resetAt
						? new Date(window.resetAt).toISOString()
						: null,
					...reportBackoff(backoffs?.[provider.id], failures),
					recentFailures: failures ?? { attempts: 0, fastFailures: 0 },
					subscriptionUse: reportSubscriptionUse(
						freshWeeklySubscriptionUse(quota, now),
					),
					pace: reportPace(pace),
					...(provider.models ? { models: provider.models } : {}),
				};
			}),
			...direct,
			...this.localModelServers,
		]);
	}

	async checkPreflight(
		executor: LocalExecutor,
		available: ExecutorAvailability,
	): Promise<ExecutorAvailability> {
		const traits = agentTraits(executor);
		const models = new Set<string | undefined>();
		if (traits.skipsLocalPreflight) return available;
		if (traits.preflightPerModel) {
			for (const rule of this.host.policy.rules) {
				for (const route of rule.routes) {
					if (route.executor === executor)
						models.add(this.host.policy.opencodeModel ?? route.model);
				}
			}
		}
		if (!models.size)
			models.add(
				traits.preflightPerModel ? this.host.policy.opencodeModel : undefined,
			);
		if (traits.preflightPerModel)
			for (const choice of this.host.policy.tools?.[executor]?.menu ?? [])
				models.add(choice.model);
		const modelFailures = new Map<string | undefined, string>();
		for (const model of models) {
			const failure = await this.host.preflight(executor, model);
			if (failure) modelFailures.set(model, failure);
		}
		if (modelFailures.size === models.size)
			return {
				available: false,
				preflightFailed: true,
				reason: [...new Set(modelFailures.values())].join("; "),
			};
		return modelFailures.size ? { ...available, modelFailures } : available;
	}

	tediStatus() {
		const scope = this.host.options.scope;
		return probeTediLane(this.host.policy.tedi, this.host.ownerEnv, {
			workspace: scope[scope.indexOf("--workspace") + 1]!,
			organization: scope[scope.indexOf("--organization") + 1]!,
		});
	}

	// Every runner on this Mac keeps its records beside this one.
	toolLoad(now: number) {
		return readToolLoad(
			basename(dirname(this.host.directory)) === "dispatchers"
				? dirname(this.host.directory)
				: this.host.directory,
			now,
			basename(dirname(this.host.directory)) !== "dispatchers",
			policyExecutors(this.host.policy),
		);
	}

	recordPick(
		item: DispatchItem,
		executor: LocalExecutor,
		provider?: string,
		tier?: string,
	) {
		try {
			recordToolPick(
				basename(dirname(this.host.directory)) === "dispatchers"
					? dirname(this.host.directory)
					: this.host.directory,
				item.id,
				item.version,
				executor,
				Date.now(),
				provider && tier
					? { provider, tier, workKind: item.workKind }
					: undefined,
			);
		} catch (error) {
			this.host.log("tool-pick-record-failed", item.id, String(error));
		}
	}
}
