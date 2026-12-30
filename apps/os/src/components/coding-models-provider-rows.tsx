import {
	platformRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { Surface } from "@/components/kumo/surface";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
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

export type ProviderGroup = "yours" | "included" | "setup";

/**
 * Built-in plans and local models stay under "Available to set up" until a
 * computer reports them. Everything else is the organization's own.
 */
function providerGroup(
	id: string,
	provider: RunnerProvider,
	reported: boolean,
): ProviderGroup {
	if (provider.kind === "tedix_included") return "included";
	const needsComputer =
		provider.kind === "subscription" || provider.kind === "local";
	return needsComputer && !reported && platformRunnerPolicy.providers?.[id]
		? "setup"
		: "yours";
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
		healthQuery,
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
	// A computer that is asleep still counts: its last report names what it has.
	const reported = new Set<string>(
		(healthQuery.data?.data ?? []).flatMap((report) => [
			report.executor,
			...(report.duty?.providers ?? [])
				.filter((item) => item.status !== "disabled")
				.map((item) => item.id),
		]),
	);
	const groups = new Map(
		ordered.map(([id, provider]) => [
			id,
			providerGroup(
				id,
				provider,
				// Without the computers' reports, nothing is known to be missing.
				!healthQuery.data ||
					reported.has(id) ||
					(provider.executor !== undefined && reported.has(provider.executor)),
			),
		]),
	);
	const numbered = ordered
		.map(([id]) => id)
		.filter((id) => groups.get(id) !== "setup");
	return ordered.map(([id, provider]) => {
		const index = numbered.indexOf(id);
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
				listed[id] !== undefined && index >= 0
					? (direction) => {
							const neighbor = numbered[index + direction];
							if (neighbor)
								commit(() => moveSource(policy, providers, id, neighbor));
						}
					: undefined,
			canMoveUp: index > 0,
			canMoveDown: index < numbered.length - 1,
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
			group: groups.get(id)!,
			/** Its place in the order Tedix tries, from 1; none until it is set up. */
			position: index >= 0 ? index + 1 : undefined,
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
	label,
	rows,
	test,
}: {
	label: string;
	rows: ReturnType<typeof buildProviderRows>;
	test: CodingModels["test"];
}) {
	const [expanded, setExpanded] = useState(false);
	const firstEnabled = rows.find(({ provider }) => provider.enabled);
	// Keep the saved order, the first enabled choice and every actionable warning.
	const preview = rows.filter(
		(row, index) =>
			index < 3 ||
			row === firstEnabled ||
			row.status.variant === "warning" ||
			row.status.variant === "error" ||
			(hasOwnCredential(row.provider) && row.spendState.isError),
	);
	const canFold =
		rows.some((row) => row.group !== "setup") && preview.length < rows.length;
	const visible = canFold && !expanded ? preview : rows;
	return (
		<Surface className="overflow-hidden p-0">
			<ul aria-label={label}>
				{visible.map(({ id, group: _group, ...props }) => (
					<ProviderRow
						key={id}
						{...props}
						testing={test?.id === id && test.running}
					/>
				))}
			</ul>
			{canFold && (
				<Button
					type="button"
					variant="ghost"
					size="sm"
					className="w-full"
					aria-expanded={expanded}
					onClick={() => setExpanded(!expanded)}
				>
					{expanded
						? "Show fewer providers"
						: `Show ${rows.length - preview.length} more (${label})`}
				</Button>
			)}
		</Surface>
	);
}
