import type {
	DispatcherHealthReport,
	ReportedProviderModel,
	ReportedProviderStatus,
} from "@tedix/api-contract/schemas/dispatcher-health";
import {
	type OrganizationRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	type LocalExecutor,
	type RoutingTier,
	runnerChoiceEffort,
} from "@tedix/api-contract/schemas/runner-routing";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { type EffortLevel, ROUTING_TIERS } from "./runner-policy";

export interface ProviderDescriptor {
	id: string;
	name: string;
	kind: "t3" | "direct";
	directExecutor?: LocalExecutor;
	effortOptionKey?: "reasoningEffort" | "effort";
	supportedEfforts: readonly EffortLevel[];
	defaultBilling: string;
}

/** A provider as the policy describes it; an unlisted id gets plain defaults. */
export function providerDescriptor(
	providers: RunnerProviders,
	id: string,
): ProviderDescriptor {
	const listed = providers[id];
	if (listed)
		return {
			id,
			name: listed.name,
			kind: listed.executor === "tedi" ? "direct" : "t3",
			directExecutor: listed.executor,
			effortOptionKey: listed.effortOption,
			supportedEfforts: listed.efforts,
			defaultBilling: listed.billing,
		};
	return {
		id,
		name: formatProviderName(id),
		kind: id === "tedi" ? "direct" : "t3",
		supportedEfforts: ["low", "medium", "high"],
		defaultBilling: "Configured provider",
	};
}

/** The provider's name from the policy, else a readable form of its id. */
export function formatProviderName(
	id: string,
	providers?: RunnerProviders,
): string {
	const listed = providers?.[id]?.name;
	if (listed) return listed;
	if (id === "claude-code") return "Claude Code";
	if (id === "t3") return "T3";
	if (id.startsWith("acpRegistry_")) {
		const slug = id.slice("acpRegistry_".length);
		return slug.charAt(0).toUpperCase() + slug.slice(1);
	}
	return id.charAt(0).toUpperCase() + id.slice(1);
}

export function splitT3Model(fullModel: string): {
	providerId: string;
	modelSlug: string;
} | null {
	const idx = fullModel.indexOf("/");
	if (idx <= 0 || idx === fullModel.length - 1) return null;
	return {
		providerId: fullModel.slice(0, idx),
		modelSlug: fullModel.slice(idx + 1),
	};
}

export function formatModelLabel(
	_providerId: string,
	modelSlug: string,
	liveModels?: readonly ReportedProviderModel[],
): string {
	const live = liveModels?.find((m) => m.id === modelSlug);
	if (live?.label) return live.label;
	return modelSlug;
}

export interface TierProviderCell {
	providerId: string;
	tier: RoutingTier;
	enabled: boolean;
	modelSlug: string | null;
	fullModel: string | null;
	effort: EffortLevel | null;
	context: string | null;
	frontier: boolean;
}

export function readTierProviderCell(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	tier: RoutingTier,
): TierProviderCell {
	const menu = policy.routing.tools?.["t3"]?.menu ?? [];
	const prefix = `${providerId}/`;
	const menuChoice = menu.find(
		(choice) => choice.difficulty === tier && choice.model.startsWith(prefix),
	);
	if (menuChoice) {
		const modelSlug = menuChoice.model.slice(prefix.length);
		return {
			providerId,
			tier,
			enabled: true,
			modelSlug,
			fullModel: menuChoice.model,
			effort: runnerChoiceEffort(menuChoice) ?? null,
			context: menuChoice.context ?? null,
			frontier: menuChoice.frontier ?? tier !== "mechanical",
		};
	}

	// Fall back to checking rules if menu is absent.
	const matchingRule = policy.routing.rules.find((rule) => rule.name === tier);
	const route = matchingRule?.routes.find(
		(r) =>
			r.executor === "t3" &&
			r.model?.startsWith(prefix) &&
			(r.tier === tier || r.tier === undefined),
	);
	if (route?.model) {
		const modelSlug = route.model.slice(prefix.length);
		const rawEffort =
			typeof route.options?.reasoningEffort === "string"
				? (route.options.reasoningEffort as EffortLevel)
				: typeof route.options?.effort === "string"
					? (route.options.effort as EffortLevel)
					: (route.effort ?? null);
		return {
			providerId,
			tier,
			enabled: true,
			modelSlug,
			fullModel: route.model,
			effort: rawEffort,
			context: null,
			frontier: tier !== "mechanical",
		};
	}

	return {
		providerId,
		tier,
		enabled: false,
		modelSlug: null,
		fullModel: null,
		effort: null,
		context: null,
		frontier: tier !== "mechanical",
	};
}

export interface ProviderSummary {
	id: string;
	name: string;
	kind: "t3" | "direct";
	directExecutor?: LocalExecutor;
	connected: boolean | null;
	statusLabel: string;
	statusTone: "success" | "warning" | "error" | "secondary";
	statusSource?: string;
	billing: string;
	allowanceLeftPercent: number | null;
	resetsAt: string | null;
	allowanceSource?: string;
	backoffUntil: string | null;
	backoffKind: NonNullable<ReportedProviderStatus["backoffKind"]> | null;
	backoffSource?: string;
	subscriptionUse?: ReportedProviderStatus["subscriptionUse"];
	subscriptionUseSource?: string;
	pace: ReportedProviderStatus["pace"] | null;
	liveModels: ReportedProviderModel[];
	/** Set when runners report this provider as a model server on their machine. */
	reportedKind?: ReportedProviderStatus["kind"];
	/** Each machine that reports this provider, with the models it has. */
	machines: {
		source: string;
		machineName: string;
		connected: boolean;
		plan?: string;
		version?: string;
		account?: string;
		versionIssue?: ReportedProviderStatus["versionIssue"];
		recommendedVersion?: string;
		models: string[];
	}[];
	liveModelCount: number;
	liveModelsSource?: string;
	enabledInRunners: boolean;
	activeTierCount: number;
}

function collectLiveProvidersFromHealth(
	reports: readonly DispatcherHealthReport[],
) {
	const map = new Map<
		string,
		{ provider: ReportedProviderStatus; source: string; machineName: string }[]
	>();
	const sorted = [...reports].sort(
		(a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt),
	);
	for (const report of sorted) {
		if (report.stale || !report.running) continue;
		const executor =
			report.executor === "any-local"
				? "Any computer"
				: formatProviderName(report.executor);
		const machineName = report.machineName ?? report.reporterId;
		const source = `${machineName} (${executor})`;
		for (const provider of report.duty?.providers ?? []) {
			const readings = map.get(provider.id) ?? [];
			readings.push({ provider, source, machineName });
			map.set(provider.id, readings);
		}
	}
	return map;
}

function collectPolicyModelsByProvider(
	policy: OrganizationRunnerPolicy,
): Map<string, Set<string>> {
	const result = new Map<string, Set<string>>();
	const add = (fullModel: string | undefined) => {
		if (!fullModel) return;
		const parsed = splitT3Model(fullModel);
		if (!parsed) return;
		let set = result.get(parsed.providerId);
		if (!set) {
			set = new Set<string>();
			result.set(parsed.providerId, set);
		}
		set.add(parsed.modelSlug);
	};
	for (const choice of policy.routing.tools?.["t3"]?.menu ?? []) {
		add(choice.model);
	}
	for (const rule of policy.routing.rules) {
		for (const route of rule.routes) {
			if (route.executor === "t3") add(route.model);
		}
	}
	return result;
}

export function resolveProviderSummaries(
	policy: OrganizationRunnerPolicy,
	healthReports: readonly DispatcherHealthReport[],
	now = Date.now(),
): ProviderSummary[] {
	const liveMap = collectLiveProvidersFromHealth(healthReports);
	const policyModels = collectPolicyModelsByProvider(policy);
	const menu = policy.routing.tools?.["t3"]?.menu ?? [];

	const providers = effectiveProviders(policy);
	// A provider that only serves chat has no coding routes to summarize.
	const providerIds: string[] = Object.keys(providers).filter(
		(id) => providers[id]?.executor || !providers[id]?.chatProviders?.length,
	);
	for (const id of liveMap.keys()) {
		if (!providerIds.includes(id)) providerIds.push(id);
	}
	for (const id of policyModels.keys()) {
		if (!providerIds.includes(id)) providerIds.push(id);
	}

	const freshRunnerCount = healthReports.filter(
		(r) => r.running && !r.stale,
	).length;
	const freshT3 = healthReports.some(
		(r) =>
			r.running &&
			!r.stale &&
			(r.executor === "t3" || r.executor === "any-local"),
	);

	return providerIds.map((id) => {
		const desc = providerDescriptor(providers, id);
		const readings = liveMap.get(id) ?? [];
		const latest = readings[0];
		const live = latest?.provider;
		const allowance = readings.find(
			({ provider }) => provider.allowanceLeftPercent != null,
		);
		// Keep the allowance, reset, and pace from the same runner report.
		const quota = allowance?.provider ?? live;
		const backoff = readings.find(
			({ provider }) => provider.backoffUntil !== undefined,
		);
		const backoffUntil = backoff?.provider.backoffUntil;
		const backoffActive = backoffUntil && Date.parse(backoffUntil) > now;
		const usage = readings.find(
			({ provider }) =>
				provider.subscriptionUse ?? provider.pace?.subscriptionUse,
		);
		const modelReading = readings.find(
			({ provider }) => provider.models !== undefined,
		);
		const models = modelReading?.provider.models ?? [];

		const billingFromMenu = menu.find(
			(c) => c.model.startsWith(`${id}/`) && c.context,
		)?.context;
		const billing = billingFromMenu ?? desc.defaultBilling;

		const activeTierCount =
			desc.kind === "direct"
				? policy.runners.includes(desc.directExecutor ?? "tedi")
					? 1
					: 0
				: ROUTING_TIERS.filter(
						(tier) => readTierProviderCell(policy, id, tier).enabled,
					).length;

		const enabledInRunners =
			desc.kind === "direct"
				? policy.runners.includes(desc.directExecutor ?? "tedi")
				: policy.runners.includes("t3") ||
					policy.runners.includes("any-local") ||
					(desc.directExecutor
						? policy.runners.includes(desc.directExecutor)
						: false);

		// Merge live models and models currently referenced in policy
		const modelMap = new Map<string, ReportedProviderModel>();
		for (const m of models) {
			modelMap.set(m.id, m);
		}
		for (const slug of policyModels.get(id) ?? []) {
			if (!modelMap.has(slug)) {
				modelMap.set(slug, { id: slug });
			}
		}

		let connected: boolean | null = null;
		let statusLabel = "No live runner";
		let statusTone: ProviderSummary["statusTone"] = "secondary";

		if (desc.id === "tedi") {
			connected = enabledInRunners;
			statusLabel = enabledInRunners ? "Enabled" : "Off";
			statusTone = enabledInRunners ? "success" : "secondary";
		} else if (live) {
			connected = live.connected;
			if (live.connected) {
				statusLabel = "Connected";
				statusTone = "success";
			} else if (live.status === "unauthenticated") {
				statusLabel = "Sign-in needed";
				statusTone = "warning";
			} else if (live.status === "disabled") {
				statusLabel = "Disabled on host";
				statusTone = "secondary";
			} else {
				statusLabel = "Not connected";
				statusTone = "error";
			}
		} else if (
			desc.directExecutor &&
			healthReports.some(
				(r) => r.running && !r.stale && r.executor === desc.directExecutor,
			)
		) {
			connected = true;
			statusLabel = "Connected";
			statusTone = "success";
		} else if (freshT3 && activeTierCount > 0) {
			connected = null;
			statusLabel = "Configured";
			statusTone = "secondary";
		} else if (freshRunnerCount === 0) {
			connected = null;
			statusLabel = "No runner online";
			statusTone = "secondary";
		} else {
			connected = false;
			statusLabel = "Not connected";
			statusTone = "secondary";
		}

		return {
			id,
			name: desc.name,
			kind: desc.kind,
			directExecutor: desc.directExecutor,
			reportedKind: readings.find(({ provider }) => provider.kind)?.provider
				.kind,
			machines: readings.map(({ provider, source, machineName }) => ({
				source,
				machineName,
				connected: provider.connected,
				plan: provider.planUsage?.plan,
				version: provider.version,
				account: provider.account,
				versionIssue: provider.versionIssue,
				recommendedVersion: provider.recommendedVersion,
				models: (provider.models ?? []).map((model) => model.id),
			})),
			connected,
			statusLabel,
			statusTone,
			statusSource: desc.id === "tedi" ? undefined : latest?.source,
			billing,
			allowanceLeftPercent: quota?.allowanceLeftPercent ?? null,
			resetsAt: quota?.resetsAt ?? null,
			allowanceSource: allowance?.source,
			backoffUntil: backoffActive ? backoffUntil : null,
			backoffKind: backoffActive
				? (backoff?.provider.backoffKind ?? "budget")
				: null,
			backoffSource: backoffActive ? backoff?.source : undefined,
			subscriptionUse:
				usage?.provider.subscriptionUse ??
				usage?.provider.pace?.subscriptionUse,
			subscriptionUseSource: usage?.source,
			pace: quota?.pace ?? null,
			liveModels: [...modelMap.values()],
			liveModelCount: models.length,
			liveModelsSource: modelReading?.source,
			enabledInRunners,
			activeTierCount,
		};
	});
}
