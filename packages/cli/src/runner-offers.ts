import type { ReportedProviderStatus } from "@tedix/api-contract/schemas/dispatcher-health";
import type { RunnerModelChoice } from "@tedix/api-contract/schemas/runner-routing";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { basename, dirname } from "node:path";
import { agentTraits } from "./agent-traits";
import { estimateWeeklySubscriptionUse } from "./lane-attempt-pricing";
import { assignedExecutor } from "./lane-dispatch-assignment";
import type { failedRoute } from "./lane-dispatch-attempts";
import type { DispatchItem } from "./lane-dispatch-projection";
import { probeTediLane } from "./lane-executor-probe";
import { type Receipt, receiptCostMicros } from "./lane-receipts";
import { routeOffer } from "./lane-route-pool";
import {
	policyExecutors,
	type LocalExecutor,
	type ExecutorAvailability,
	type RoutingPolicy,
} from "./lane-routing";
import type { ServeOptions } from "./lane-serve-options";
import { readToolLoad, recordToolPick, type ToolLoad } from "./lane-tool-load";
import { refreshReceiptIndex } from "./receipt-index";
import type { LocalModelServers } from "./local-model-placement";
import { configuredLocalServers } from "./local-model-servers";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";
import { recordProviderAllowances } from "./runner-offer-allowances";
import { offerBackoffReason } from "./runner-offer-backoff";
import {
	checkOfferPreflight,
	eligibleOfferExecutors,
	offerWork,
	type PlacementOffer,
} from "./runner-offer-routing";
import type { EffectiveRunnerPolicy } from "./runner-policy-client";
import type {
	AttemptQuotaSample,
	BudgetSnapshot,
	ExecutorBudgets,
} from "./scheduler-budget";
import { allowanceForRouting, routingPolicyForOwner } from "./scheduler-pacing";
import { routeLocalWork } from "./scheduler-placement";
import { policyForWork } from "./runner-model-upgrades";
import {
	missingSharedAccountOrganization,
	sharedAccountCapReason,
	sharedAccountSlot,
} from "./scheduler-shared-accounts";
import { startupCreditKey } from "./scheduler-startup-credits";

export type SharedAccountCheck = (
	executor: LocalExecutor,
	model: string | undefined,
) => string | undefined;

interface RunnerOffersHost {
	policy: RoutingPolicy;
	organizationPolicy?: EffectiveRunnerPolicy;
	availability: Record<LocalExecutor, ExecutorAvailability>;
	budgets: ExecutorBudgets;
	attemptQuota: ReadonlyMap<string, AttemptQuotaSample[]>;
	ownerEnv: NodeJS.ProcessEnv;
	deps: Pick<
		RunnerDeps,
		"hasRepository" | "discoverLocalModelServers" | "machineAdmission"
	>;
	options: Pick<ServeOptions, "repo" | "scope">;
	directory: string;
	reviewExcludedLane: (item: DispatchItem) => unknown;
	identityApproval: (executor: LocalExecutor) => string | undefined;
	preflight: (
		executor: LocalExecutor,
		model: string | undefined,
	) => Promise<string | undefined>;
	log: RunnerLog["log"];
}

/** Admission refuses these too; not offering them saves the try. */
function tediReviewRefusal(
	{ metadata }: Pick<DispatchItem, "metadata">,
	tedi: string | undefined,
) {
	const { reviewStep, reviewExcludedTedis, onlyTedis } = metadata ?? {};
	if (reviewStep === "publish")
		return "a tedi cannot publish the commit under review";
	if (!tedi) return;
	if (Array.isArray(reviewExcludedTedis) && reviewExcludedTedis.includes(tedi))
		return "the tedi that wrote the change does not review it";
	if (Array.isArray(onlyTedis) && onlyTedis.length && !onlyTedis.includes(tedi))
		return "the Work continues with the tedi that wrote its change";
	return;
}

export class RunnerOffers {
	constructor(private readonly host: RunnerOffersHost) {}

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
	liveOffer(policy = this.host.policy): PlacementOffer {
		return routeOffer(policy) === "all" ? "all" : "rules";
	}

	sharedAccountCheck(
		item: DispatchItem,
		policy = this.host.policy,
	): SharedAccountCheck {
		let load:
			| ReturnType<RunnerDeps["machineAdmission"]["sharedAccountLoad"]>
			| undefined;
		return (executor, model) => {
			const slot = sharedAccountSlot(policy, item.orgId, executor, model);
			if (!slot) return;
			if (!slot.key) return missingSharedAccountOrganization;
			if (load === undefined)
				load = this.host.deps.machineAdmission.sharedAccountLoad();
			if (!load)
				return `Could not check capacity for shared account ${slot.name}`;
			return sharedAccountCapReason(slot, load.get(slot.key) ?? 0);
		};
	}

	route(
		item: DispatchItem,
		executor = String(assignedExecutor(item)),
		policy = this.host.policy,
		options?: {
			stick?: boolean;
			modelChoice?: RunnerModelChoice;
			retry?: ReturnType<typeof failedRoute>;
			load?: Record<LocalExecutor, ToolLoad>;
			sharedAccountCheck?: SharedAccountCheck;
			offer?: PlacementOffer;
			resuming?: boolean;
		},
	) {
		if (options?.modelChoice && !options.resuming)
			policy = policyForWork(policy, item);
		const work = offerWork(item, executor, {
			offer: options?.offer,
			ownerEnv: this.host.ownerEnv,
			machineWritesOff:
				this.host.organizationPolicy?.policy.machineWriteMode === "off",
			hasRepository: () => this.host.deps.hasRepository(this.host.options.repo),
		});
		const load = options?.load ?? this.toolLoad(Date.now());
		const sharedAccountCheck =
			options?.sharedAccountCheck ?? this.sharedAccountCheck(item, policy);
		const availability = options?.stick
			? { ...this.host.availability }
			: eligibleOfferExecutors(
					policy,
					this.host.availability,
					this.host.identityApproval,
				);
		return routeLocalWork(
			work,
			routingPolicyForOwner(
				policy,
				item.accountableOwnerType === "user" ? item.accountableOwnerId : null,
			),
			availability,
			this.host.budgets,
			Date.now(),
			{
				modelChoice: options?.modelChoice,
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
					: (executor, model) =>
							sharedAccountCheck(executor, model) ??
							this.routeBackoff(item, executor, model, load),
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

	/** The headroom and weekly pace of the subscription one model runs on. */
	modelAllowance(
		item: DispatchItem,
		executor: LocalExecutor,
		model: string | undefined,
		policy = this.host.policy,
	) {
		const now = Date.now();
		const ownerPolicy = routingPolicyForOwner(
			policy,
			item.accountableOwnerType === "user" ? item.accountableOwnerId : null,
		);
		let id: string = executor;
		let quota = this.host.budgets[executor];
		let headroom: number | undefined;
		if (agentTraits(executor).hostedMultiProvider) {
			const separator = model?.indexOf("/") ?? -1;
			if (!model || separator < 1) return { headroom, pace: undefined };
			id = model.slice(0, separator);
			const name = model.slice(separator + 1);
			const provider = this.host.availability[executor]?.t3?.providers.find(
				(row) => row.id === id,
			);
			quota = provider?.quota?.(name);
			headroom = provider?.headroom(name, now, ownerPolicy.signalMaxAgeMs);
		}
		const { pace } = allowanceForRouting(
			ownerPolicy,
			id,
			quota,
			now,
			headroom,
			executor,
		);
		return { headroom, pace };
	}

	routeBackoff(
		item: Pick<DispatchItem, "id" | "metadata">,
		executor: LocalExecutor,
		model: string | undefined,
		load?: Record<LocalExecutor, ToolLoad>,
	) {
		const refused =
			agentTraits(executor).executorIdIsTedi && tediReviewRefusal(item, model);
		if (refused) return refused;
		const reason = offerBackoffReason(
			this.host.directory,
			executor,
			model,
			this.host.budgets[executor]?.providerBackoffs,
			load,
		);
		if (reason) this.host.log("route-backoff", item.id, `Skipped ${reason}`);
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
				recordProviderAllowances(this.host, servers);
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
			recordProviderAllowances(this.host, this.localModelServers);
			this.refreshLocalModelServers();
		} catch {
			// A provider that cannot report telemetry can still run Work.
		}
	}

	checkPreflight(executor: LocalExecutor, available: ExecutorAvailability) {
		return checkOfferPreflight(
			this.host.policy,
			this.host.preflight,
			executor,
			available,
		);
	}

	tediStatus() {
		const scope = this.host.options.scope;
		return probeTediLane(this.host.policy.tedi, this.host.ownerEnv, {
			workspace: scope[scope.indexOf("--workspace") + 1]!,
			organization: scope[scope.indexOf("--organization") + 1]!,
		});
	}

	/** Reads changed records of this Mac's runners without holding the loop. */
	async refreshToolLoad() {
		const parent = dirname(this.host.directory);
		if (basename(parent) === "dispatchers") await refreshReceiptIndex(parent);
	}

	// Every runner on this Mac keeps its records beside this one.
	toolLoad(now: number) {
		// A pass over a long list outlasts one refresh.
		void this.refreshToolLoad();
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
