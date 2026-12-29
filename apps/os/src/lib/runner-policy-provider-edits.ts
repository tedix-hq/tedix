import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import { ownModelName } from "@tedix/api-contract/schemas/model-fallback";
import { gatewayProviderOfRef } from "@tedix/api-contract/schemas/provider-execution";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import {
	type OrganizationRunnerPolicy,
	type RunnerProviderModel,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	RUNNER_POLICY_MAX_MODELS_PER_PROVIDER,
	type ApiKeyVendor,
	type RunnerProvider,
} from "@tedix/api-contract/schemas/runner-providers";
import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { type WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import {
	effectiveProviders,
	providerKeyFor,
	routeProvider,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	gatewayForModelRef,
	withProviders,
} from "@tedix/api-contract/utils/runner-providers";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { PROVIDER_TEMPLATES } from "./runner-policy";
import type { RunnerProviderGateway } from "./runner-policy-gateway-headers";
import {
	formatProviderName,
	type ProviderSummary,
} from "./runner-policy-providers-read";

const slugOf = (text: string) =>
	text
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-|-$/g, "");

/** Add a provider from a driver template. A second instance of a driver gets its own id. */
export function addProvider(
	policy: OrganizationRunnerPolicy,
	input: { templateKey: string; name: string },
): { policy: OrganizationRunnerPolicy; id: string } {
	const template = PROVIDER_TEMPLATES.find((t) => t.key === input.templateKey);
	if (!template) throw new Error("Choose a provider type.");
	const name = input.name.trim();
	if (!name) throw new Error("Name the provider.");
	let id = template.id;
	const result = withProviders(policy, (providers) => {
		if (providers[id]) id = `${template.id}-${slugOf(name) || "2"}`;
		if (providers[id])
			throw new Error(`A provider with id ${id} already exists.`);
		providers[id] = {
			...template.provider,
			name,
			models: {},
		};
	});
	return { policy: result, id };
}

export const API_KEY_VENDOR_LABELS: Record<ApiKeyVendor, string> = {
	"aws-bedrock": "Amazon Bedrock",
	anthropic: "Anthropic",
	openai: "OpenAI",
	"azure-openai": "Azure OpenAI",
	"workers-ai": "Cloudflare Workers AI",
	google: "Google Gemini",
};

export {
	gatewayHeaderSecretName,
	gatewaySecretName,
	gatewaySecretRef,
	parseGatewayHeaderLines,
	type RunnerProviderGateway,
} from "./runner-policy-gateway-headers";

/**
 * Add or update the organization's own AI gateway. Chat offers each model it
 * lists, as `gateway/<name>/<model>`; the gateway bills those calls itself.
 */
export function setGatewayProvider(
	policy: OrganizationRunnerPolicy,
	input: {
		id: string;
		name: string;
		gateway: RunnerProviderGateway;
		enabled: boolean;
		/** Model ids to offer; models already listed stay. */
		models: string[];
	},
): OrganizationRunnerPolicy {
	return withProviders(policy, (providers) => {
		const existing = providers[input.id];
		if (existing && existing.kind !== "gateway")
			throw new Error(`A provider with id ${input.id} already exists.`);
		const models = { ...existing?.models };
		for (const model of input.models) {
			const id = model.trim();
			if (id && !/\s/.test(id) && !models[id]) models[id] = {};
		}
		providers[input.id] = {
			billing: "Your own gateway: it bills you, Tedix adds no fee",
			efforts: [],
			...existing,
			name: input.name.trim(),
			kind: "gateway",
			enabled: input.enabled,
			gateway: input.gateway,
			models,
		};
	});
}

/** Set or clear a provider's monthly spend limit in US dollars. */
export function setProviderSpendLimit(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	limitUsd: number | null,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) throw new Error("That provider no longer exists.");
		const { monthlySpendLimitUsd: _old, ...rest } = provider;
		providers[providerId] =
			limitUsd === null ? rest : { ...rest, monthlySpendLimitUsd: limitUsd };
	});
}

/** Turn the owner's standing approval of coding Work on an own key or gateway on or off. */
export function setProviderUseForCodingWork(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	on: boolean,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) throw new Error("That provider no longer exists.");
		const { useForCodingWork: _old, ...rest } = provider;
		providers[providerId] = on ? { ...rest, useForCodingWork: true } : rest;
	});
}

export const PROVIDER_EFFORT_LEVELS = [
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
] as const;

/** Save the efforts a provider offers, strongest last; at least one stays on. */
export function setProviderEfforts(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	efforts: readonly string[],
) {
	const chosen = PROVIDER_EFFORT_LEVELS.filter((level) =>
		efforts.includes(level),
	);
	if (chosen.length === 0) throw new Error("Keep at least one effort on.");
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) throw new Error("That provider no longer exists.");
		providers[providerId] = { ...provider, efforts: chosen };
	});
}

export function removeProvider(
	policy: OrganizationRunnerPolicy,
	providerId: string,
) {
	return withProviders(policy, (providers) => {
		delete providers[providerId];
	});
}

export function providerRemovalUses(input: {
	id: string;
	policy: OrganizationRunnerPolicy;
	chatCatalog: {
		personChatModelRef?: string | null;
		models: readonly ModelCatalogModel[];
	};
	work: readonly Pick<WorkItem, "id" | "title" | "metadata">[];
	tedis: readonly Pick<
		TediType,
		"id" | "name" | "displayName" | "primaryModel"
	>[];
	machines: readonly Pick<ProviderSummary["machines"][number], "source">[];
}) {
	const { id, policy, chatCatalog, work, tedis, machines } = input;
	const providers = Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy.sourceOrder),
	);
	const provider = providers[id];
	if (!provider) return [];

	const uses: { key: string; label: string }[] = [];
	/** The model behind a ref, when this provider is the one that serves it. */
	const served = (ref: string | null | undefined) => {
		const model = chatCatalog.models.find((model) => model.ref === ref);
		if (!model || !provider.enabled) return undefined;
		const vendor = provider.apiKey?.vendor;
		const serves =
			provider.kind === "gateway"
				? gatewayForModelRef(providers, model.ref)?.id === id
				: vendor
					? vendor === model.provider &&
						providerKeyFor(providers, vendor, model.modelId)?.id === id
					: provider.chatProviders?.includes(model.provider);
		return serves ? model : undefined;
	};
	const ownDefault = policy.newChatModelRef;
	if (ownDefault) {
		const model = parseModelRef(ownDefault);
		const key =
			model && provider.apiKey
				? providerKeyFor(providers, provider.apiKey.vendor, model.modelId)
				: null;
		if (
			gatewayProviderOfRef(ownDefault) === id ||
			(model?.provider === provider.apiKey?.vendor &&
				(key?.id === id ||
					(!key && model && Object.hasOwn(provider.models, model.modelId))))
		) {
			const label = chatCatalog.models.find(({ ref }) => ref === ownDefault);
			uses.push({
				key: `New chats start on:${ownDefault}`,
				label: `New chats start on: ${label?.presentation?.displayName ?? label?.label ?? ownModelName(ownDefault)}. New chats and schedules without a model wait for another choice without using Tedix credits.`,
			});
		}
	}
	for (const [purpose, ref] of [
		["Chat default model", ownDefault ? null : chatCatalog.personChatModelRef],
		["Background model", policy.backgroundModelRef],
	] as const) {
		const model = served(ref);
		if (model)
			uses.push({
				key: `${purpose}:${model.ref}`,
				label: `${purpose}: ${model.presentation?.displayName ?? model.label}. ${
					purpose === "Background model"
						? "Chat titles and summaries stop until you choose another."
						: "Schedules and chats where nobody picked a model then use Tedix’s default model, paid with Tedix credits."
				}`,
			});
	}

	for (const tedi of tedis) {
		const model = served(tedi.primaryModel?.ref);
		if (!model) continue;
		const after = runsOnOwnAi(model.ref)
			? "It stops answering until someone chooses another model for it."
			: "It then uses Tedix credits if Tedix offers this model, or stops answering.";
		uses.push({
			key: `tedi:${tedi.id}`,
			label: `Tedi ${tedi.displayName ?? tedi.name}: ${model.label}. ${after}`,
		});
	}

	const usesProvider = (executor: string, model?: string) =>
		routeProvider(providers, { tool: executor, model: model ?? null })?.id ===
		id;
	for (const [ruleIndex, rule] of policy.routing.rules.entries()) {
		for (const [routeIndex, route] of rule.routes.entries()) {
			if (!usesProvider(route.executor, route.model)) continue;
			const target = [route.tier, route.model ?? route.executor]
				.filter(Boolean)
				.join(" · ");
			uses.push({
				key: `route:${ruleIndex}:${routeIndex}:${rule.name}:${target}`,
				label: `Routing rule ${rule.name}: ${target}`,
			});
		}
	}
	for (const [executor, tool] of Object.entries(policy.routing.tools ?? {})) {
		for (const model of new Set(tool?.menu?.map((choice) => choice.model))) {
			if (usesProvider(executor, model))
				uses.push({
					key: `menu:${executor}:${model}`,
					label: `Routing menu for ${formatProviderName(executor)}: ${model}`,
				});
		}
	}

	const workTitles = new Map(work.map((item) => [item.id, item.title]));
	const pins: { workItemId: string; executor: string; model: string }[] = [
		...(policy.routing.workModels ?? []),
	];
	for (const item of work) {
		const pin = laneDispatchModelRequirement(item.metadata?.laneDispatch);
		if (pin) pins.push({ workItemId: item.id, ...pin });
	}
	const seenPins = new Set<string>();
	for (const { workItemId, executor, model } of pins) {
		const key = `work:${workItemId}:${executor}:${model}`;
		if (!usesProvider(executor, model) || seenPins.has(key)) continue;
		seenPins.add(key);
		uses.push({
			key,
			label: `Pinned Work ${workTitles.get(workItemId) ?? workItemId}: ${model}`,
		});
	}
	for (const source of new Set(machines.map((machine) => machine.source)))
		uses.push({ key: `machine:${source}`, label: `Reported by ${source}` });
	return uses;
}

export function setProviderEnabled(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	enabled: boolean,
	/** A reported provider the policy does not list yet is added with this entry. */
	create?: RunnerProvider,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId] ?? create;
		if (!provider) return;
		providers[providerId] = { ...provider, enabled };
	});
}

/**
 * A model server a runner reports that the policy does not list yet. It starts
 * off: an organization turns it on before Clef routes Work to it.
 */
export function reportedLocalProvider(
	summary: ProviderSummary,
): RunnerProvider {
	return {
		name: summary.name,
		kind: "local",
		enabled: false,
		billing: "Runs on your own machine",
		efforts: [],
		executor: "opencode",
		models: {},
	};
}

/** Show or hide one model; a model the policy did not list yet gets a row. */
export function setModelHidden(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
	hidden: boolean,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) return;
		const model = { ...provider.models[slug] };
		if (hidden) model.hidden = true;
		else delete model.hidden;
		provider.models[slug] = model;
	});
}

/** Set the good-at line Clef reads for one model. An empty line clears it. */
export function setModelGoodAt(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
	goodAt: string,
) {
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (!provider) return;
		const model = { ...provider.models[slug] };
		const line = goodAt.trim();
		if (line) model.goodAt = line;
		else delete model.goodAt;
		provider.models[slug] = model;
	});
}

/** The limits and prices an admin can set on a model models.dev does not list. */
export type ModelLimitsAndPrices = Pick<RunnerProviderModel, "limit" | "cost">;

/** Set context, output limit and prices for one model; a missing field clears it. */
export function setModelLimitsAndPrices(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
	values: ModelLimitsAndPrices,
) {
	return withProviders(policy, (providers) => {
		const model = providers[providerId]?.models[slug];
		if (!model) return;
		const limit = { ...model.limit, ...values.limit };
		const cost = { ...model.cost, ...values.cost };
		model.limit = Object.values(limit).some((value) => value !== undefined)
			? limit
			: undefined;
		model.cost = Object.values(cost).some((value) => value !== undefined)
			? cost
			: undefined;
	});
}

/**
 * Add listed models that the provider does not have yet, hidden until
 * someone turns them on. Keep existing settings and count new models that don't fit.
 */
export function addListedProviderModels(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	listed: string[],
): { policy: OrganizationRunnerPolicy; added: string[]; leftOut: number } {
	const known = effectiveProviders(policy)[providerId]?.models ?? {};
	const newModels = [
		...new Set(listed.map((id) => id.trim()).filter((id) => id)),
	].filter((id) => id.length <= 200 && !/\s/.test(id) && !(id in known));
	const available = Math.max(
		0,
		RUNNER_POLICY_MAX_MODELS_PER_PROVIDER - Object.keys(known).length,
	);
	const added = newModels.slice(0, available);
	const leftOut = newModels.length - added.length;
	if (added.length === 0) return { policy, added, leftOut };
	return {
		policy: withProviders(policy, (providers) => {
			const provider = providers[providerId];
			if (!provider) return;
			for (const id of added) provider.models[id] = { hidden: true };
		}),
		added,
		leftOut,
	};
}
