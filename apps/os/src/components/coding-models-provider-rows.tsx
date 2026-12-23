import {
	platformRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { Surface } from "@/components/kumo/surface";
import { moveSource } from "@/lib/runner-policy";
import {
	setProviderEnabled,
	setProviderUseForCodingWork,
} from "@/lib/runner-policy-provider-edits";
import type { ProviderActions } from "./coding-models-actions";
import { ProviderRow } from "./coding-models-provider-row";
import { hasOwnCredential, offersCodingWork } from "./coding-models-shared";
import { providerStatus } from "./coding-models-status";
import type { CodingModels } from "./use-coding-models";

/**
 * Your own keys and gateways, and providers the organization added itself.
 * Tedix's built-in sources and model servers runners report are turned off
 * instead.
 */
export function canRemove(
	id: string,
	provider: RunnerProvider,
	listed: RunnerProviders,
) {
	if (!listed[id] || provider.kind === "tedix_included") return false;
	return hasOwnCredential(provider) || !platformRunnerPolicy.providers?.[id];
}

// The details sheet uses the same controls and status as the corresponding row.
export function buildProviderRows(
	{
		policy,
		providers,
		listed,
		planBlock,
		summaries,
		spendFor,
		checkFor,
		spendQuery,
		canEdit,
		save,
		commit,
		runTest,
	}: CodingModels,
	{
		onDetails,
		onReplace,
		onLimit,
		onEnableCodingWork,
		onRemove,
	}: {
		onDetails: (id: string) => void;
		onReplace: (id: string, provider: RunnerProvider) => void;
		onLimit: (id: string) => void;
		onEnableCodingWork: (id: string) => void;
		onRemove: (id: string) => void;
	},
) {
	const ordered = orderedProviders(providers, policy.sourceOrder);
	return ordered.map(([id, provider], index) => {
		const ownCredential = hasOwnCredential(provider);
		const actions: ProviderActions = {
			onDetails: () => onDetails(id),
			onTest: ownCredential
				? () => {
						onDetails(id);
						runTest(id);
					}
				: undefined,
			onReplace: ownCredential ? () => onReplace(id, provider) : undefined,
			onLimit: ownCredential ? () => onLimit(id) : undefined,
			onCodingWork: offersCodingWork(provider)
				? () =>
						provider.useForCodingWork
							? commit(() => setProviderUseForCodingWork(policy, id, false))
							: onEnableCodingWork(id)
				: undefined,
			onMove:
				listed[id] !== undefined
					? (direction) =>
							commit(() => moveSource(policy, providers, id, direction))
					: undefined,
			canMoveUp: index > 0,
			canMoveDown: index < ordered.length - 1,
			onRemove: canRemove(id, provider, listed)
				? () => onRemove(id)
				: undefined,
		};
		const spend = spendFor(id);
		const incomplete = spendQuery.data?.continuation?.some(
			(part) =>
				part.section === "providers" &&
				(!part.providerId || part.providerId === id),
		);
		return {
			id,
			provider,
			status:
				provider.enabled && provider.kind === "tedix_included" && planBlock
					? {
							label: "Plan inactive",
							variant: "warning" as const,
							detail: planBlock,
						}
					: providerStatus(provider, summaries.get(id), spend, checkFor(id)),
			spend,
			spendState: incomplete
				? {
						...spendQuery,
						isError: true,
						error: new Error("Provider spend did not finish in time."),
					}
				: spendQuery,
			canEdit,
			busy: save.isPending,
			onToggle: (enabled: boolean) =>
				commit(() => setProviderEnabled(policy, id, enabled, provider)),
			actions,
		};
	});
}

export function ProviderRows({
	rows,
	test,
}: {
	rows: ReturnType<typeof buildProviderRows>;
	test: CodingModels["test"];
}) {
	return (
		<Surface className="overflow-hidden p-0">
			<ul aria-label="Providers, in the order they are tried">
				{rows.map(({ id, ...props }, index) => (
					<ProviderRow
						key={id}
						{...props}
						position={index + 1}
						testing={test?.id === id && test.running}
					/>
				))}
			</ul>
		</Surface>
	);
}
