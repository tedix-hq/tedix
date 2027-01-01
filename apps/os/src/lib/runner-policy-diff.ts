import { diffComputerLimits } from "@/lib/computer-limits";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import { PROVIDER_KIND_LABELS, ROUTING_TIERS } from "./runner-policy";
import {
	formatProviderName,
	readTierProviderCell,
	splitT3Model,
	type TierProviderCell,
} from "./runner-policy-providers-read";
import { readTierFallbackRoutes } from "./runner-policy-tiers";
import { absoluteTime } from "./time";
import { computers } from "./this-computer";

/**
 * Produces plain-English diff lines between two runner policies.
 * Used for both revision history diffs and save confirmation messages.
 */
export function diffRunnerPolicies(
	previous: OrganizationRunnerPolicy | null,
	next: OrganizationRunnerPolicy,
	workTitles?: ReadonlyMap<string, string>,
): string[] {
	if (!previous) {
		return ["Created the organization’s own settings."];
	}
	const lines: string[] = [];
	const workLabel = (workItemId: string) =>
		workTitles?.get(workItemId) || `Work ${workItemId.slice(0, 8)}`;

	if (previous.backgroundModelRef !== next.backgroundModelRef)
		lines.push(
			`Background model: ${next.backgroundModelRef ?? "Tedix default"}`,
		);
	const previousLead = previous.routing.temporaryPaceLead;
	const lead = next.routing.temporaryPaceLead;
	if (
		previousLead?.endsAt !== lead?.endsAt ||
		previousLead?.extraPercent !== lead?.extraPercent ||
		previousLead?.plans?.join() !== lead?.plans?.join()
	)
		lines.push(
			lead
				? `Raised the subscription pace by up to ${lead.extraPercent} points${lead.plans ? ` for ${lead.plans.join(", ")}` : ""} until ${absoluteTime(lead.endsAt)}`
				: "Ended extra subscription usage",
		);

	// 1. Compare tier x provider cells
	const providers = {
		...effectiveProviders(previous),
		...effectiveProviders(next),
	};
	const allProviders = new Set<string>(
		Object.entries(providers)
			.filter(([, p]) => p.executor !== "tedi")
			.map(([id]) => id),
	);
	for (const p of [previous, next]) {
		for (const choice of p.routing.tools?.["t3"]?.menu ?? []) {
			const parsed = splitT3Model(choice.model);
			if (parsed) allProviders.add(parsed.providerId);
		}
	}

	const formatCell = (cell: TierProviderCell) => {
		if (!cell.enabled || !cell.modelSlug) return "off";
		return cell.effort ? `${cell.modelSlug} (${cell.effort})` : cell.modelSlug;
	};

	for (const providerId of allProviders) {
		const name = formatProviderName(providerId, providers);
		for (const tier of ROUTING_TIERS) {
			const before = readTierProviderCell(previous, providerId, tier);
			const after = readTierProviderCell(next, providerId, tier);
			const beforeText = formatCell(before);
			const afterText = formatCell(after);
			if (beforeText !== afterText) {
				if (!before.enabled && after.enabled) {
					lines.push(`${name} · ${tier}: enabled with ${afterText}`);
				} else if (before.enabled && !after.enabled) {
					lines.push(`${name} · ${tier}: turned off (was ${beforeText})`);
				} else {
					lines.push(`${name} · ${tier}: ${beforeText} → ${afterText}`);
				}
			}
		}
	}

	lines.push(...diffRunnerProviders(previous, next));

	// 2. Compare enabled runners
	const prevRunners = new Set(previous.runners);
	const nextRunners = new Set(next.runners);
	for (const r of nextRunners) {
		if (!prevRunners.has(r))
			lines.push(`Enabled ${formatProviderName(r, providers)} for routing`);
	}
	for (const r of prevRunners) {
		if (!nextRunners.has(r))
			lines.push(`Disabled ${formatProviderName(r, providers)} for routing`);
	}

	if (Boolean(previous.coordinated) !== Boolean(next.coordinated)) {
		lines.push(
			`Share unassigned tasks across ${computers}: ${previous.coordinated ? "on" : "off"} → ${next.coordinated ? "on" : "off"}`,
		);
	}
	if (
		(previous.machineWriteMode ?? "allow") !==
		(next.machineWriteMode ?? "allow")
	) {
		lines.push(
			next.machineWriteMode === "off"
				? "Blocked changes and commands on all connected computers"
				: "Allowed changes and commands where each computer permits them",
		);
	}
	lines.push(
		...diffComputerLimits(previous.computerLimits, next.computerLimits),
	);
	if ((previous.rules ?? "") !== (next.rules ?? "")) {
		lines.push(
			next.rules
				? `Default instructions for agents: ${previous.rules ?? "none"} → ${next.rules}`
				: `Cleared default instructions for agents (was ${previous.rules})`,
		);
	}

	// 3. Compare Work model pins
	const pinKey = (p: { workItemId: string; executor: string }) =>
		`${p.workItemId}:${p.executor}`;
	const prevPins = new Map(
		(previous.routing.workModels ?? []).map((p) => [pinKey(p), p]),
	);
	const nextPins = new Map(
		(next.routing.workModels ?? []).map((p) => [pinKey(p), p]),
	);
	for (const [key, pin] of nextPins) {
		const before = prevPins.get(key);
		const title = workLabel(pin.workItemId);
		if (!before) {
			lines.push(
				`Pinned ${title} to ${formatProviderName(pin.executor, providers)} (${pin.model})`,
			);
		} else if (before.model !== pin.model) {
			lines.push(
				`${title} pin on ${formatProviderName(pin.executor, providers)}: ${before.model} → ${pin.model}`,
			);
		}
	}
	for (const [key, pin] of prevPins) {
		if (!nextPins.has(key)) {
			lines.push(
				`Unpinned ${workLabel(pin.workItemId)} from ${formatProviderName(pin.executor, providers)}`,
			);
		}
	}

	// 4. Compare fallback order for each tier
	for (const tier of ROUTING_TIERS) {
		const prevOrder = readTierFallbackRoutes(previous, tier)
			.map((r) => r.label)
			.join(" → ");
		const nextOrder = readTierFallbackRoutes(next, tier)
			.map((r) => r.label)
			.join(" → ");
		if (prevOrder !== nextOrder) {
			lines.push(
				`Changed which model Tedix tries next for ${tier} tasks: ${prevOrder || "none"} → ${nextOrder || "none"}`,
			);
		}
	}

	if ((previous.tedixCredits ?? "on") !== (next.tedixCredits ?? "on"))
		lines.push(`Tedix credits turned ${next.tedixCredits ?? "on"}`);
	if (
		(previous.providerFallback ?? "own_only") !==
		(next.providerFallback ?? "own_only")
	)
		lines.push(
			next.providerFallback === "tedix_included"
				? "Own providers may fall back to Tedix included"
				: "Own providers stop instead of falling back to Tedix included",
		);
	if (
		(previous.sourceOrder ?? []).join(",") !==
		(next.sourceOrder ?? []).join(",")
	)
		lines.push("Changed the order of sources");

	if (lines.length === 0) {
		lines.push("Settings updated.");
	}
	return lines;
}

/** What a provider test found, in plain words for the Providers page. */
export function describeProviderTest(
	status:
		| "ok"
		| "auth_failed"
		| "rate_limited"
		| "no_credit"
		| "unreachable"
		| "no_models",
	models: number,
): string {
	switch (status) {
		case "ok":
			return models
				? `Works. The key can use ${models} ${models === 1 ? "model" : "models"}; pick the ones to turn on.`
				: "Works. This provider lists no models, so add the model ids you want by hand.";
		case "auth_failed":
			return "The provider refused the key. Replace it with a key that is valid and allowed to make calls.";
		case "rate_limited":
			return "The key is valid, but the provider is getting too many requests from this account. Wait a minute, then test again.";
		case "no_credit":
			return "The key is valid, but its account has no credit left or has reached its spending limit. Add credit with the provider, then test again.";
		case "unreachable":
			return "Tedix could not get an answer from the provider. Check the address and that the service is up, then test again.";
		case "no_models":
			return "The key is accepted but no model is available to it. Check the plan or project the key belongs to.";
	}
}

/** Plain lines for provider changes, for the revision note. */
export function diffRunnerProviders(
	previous: OrganizationRunnerPolicy,
	next: OrganizationRunnerPolicy,
): string[] {
	const before = effectiveProviders(previous);
	const after = effectiveProviders(next);
	const lines: string[] = [];
	for (const [id, provider] of Object.entries(before))
		if (!after[id]) lines.push(`Removed provider ${provider.name}`);
	for (const [id, provider] of Object.entries(after)) {
		const was = before[id];
		if (!was) {
			lines.push(`Added provider ${provider.name}`);
			continue;
		}
		const start = lines.length;
		if (was.name !== provider.name)
			lines.push(`Renamed ${was.name} to ${provider.name}`);
		if (stableStringify(was.apiKey) !== stableStringify(provider.apiKey))
			lines.push(`${provider.name}: updated key settings`);
		if (stableStringify(was.gateway) !== stableStringify(provider.gateway))
			lines.push(`${provider.name}: updated gateway settings`);
		if (was.monthlySpendLimitUsd !== provider.monthlySpendLimitUsd)
			lines.push(
				provider.monthlySpendLimitUsd === undefined
					? `${provider.name}: removed spend limit`
					: `${provider.name}: spend limit $${provider.monthlySpendLimitUsd} a month`,
			);
		if (
			(was.useForCodingWork === true) !==
			(provider.useForCodingWork === true)
		)
			lines.push(
				`${provider.name}: ${provider.useForCodingWork ? "used for coding Work without asking each time" : "coding Work asks for approval again"}`,
			);
		if (was.efforts.join() !== provider.efforts.join())
			lines.push(
				`${provider.name}: efforts ${provider.efforts.join(", ") || "none"}`,
			);
		if (was.enabled !== provider.enabled)
			lines.push(
				`${provider.name}: ${provider.enabled ? "turned on" : "turned off"}`,
			);
		if (was.kind !== provider.kind)
			lines.push(
				`${provider.name}: now ${PROVIDER_KIND_LABELS[provider.kind].toLowerCase()}`,
			);
		for (const slug of Object.keys(was.models))
			if (!provider.models[slug])
				lines.push(`${provider.name}: removed model ${slug}`);
		for (const [slug, model] of Object.entries(provider.models)) {
			const old = was.models[slug];
			if (!old) {
				lines.push(`${provider.name}: added model ${slug}`);
				continue;
			}
			if (Boolean(old.hidden) !== Boolean(model.hidden))
				lines.push(
					`${provider.name}: ${model.hidden ? "hid" : "showed"} ${slug}`,
				);
			if ((old.goodAt ?? "") !== (model.goodAt ?? ""))
				lines.push(`${provider.name}: changed what ${slug} is good at`);
			if (
				old.limit?.context !== model.limit?.context ||
				old.limit?.output !== model.limit?.output ||
				old.cost?.input !== model.cost?.input ||
				old.cost?.output !== model.cost?.output
			)
				lines.push(`${provider.name}: changed limits or prices of ${slug}`);
		}
		if (
			lines.length === start &&
			stableStringify(was) !== stableStringify(provider)
		)
			lines.push(`${provider.name}: updated provider settings`);
	}
	return lines;
}
