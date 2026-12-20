import type { ReportedProviderModel } from "@tedix/api-contract/schemas/dispatcher-health";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import type { LocalExecutor } from "@tedix/api-contract/schemas/runner-routing";
import type { EffortLevel } from "./runner-policy";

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
