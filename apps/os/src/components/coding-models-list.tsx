import { ListLayout } from "@/components/kumo/page-shell";
import {
	platformRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import {
	addCustomModel,
	canListProviderKeyModels,
} from "@tedix/api-contract/utils/runner-providers";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import { type ReactNode, useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Sheet, SheetContent } from "@/components/kumo/sheet";
import { Surface } from "@/components/kumo/surface";
import { TabsContent } from "@/components/kumo/tabs";
import { ListEmpty, ListState } from "@/components/list-state";
import { moveSource } from "@/lib/runner-policy";
import {
	providerRemovalUses,
	setModelGoodAt,
	setModelLimitsAndPrices,
	setModelHidden,
	setProviderEfforts,
	setProviderEnabled,
	setProviderSpendLimit,
	setProviderUseForCodingWork,
} from "@/lib/runner-policy-provider-edits";
import { ProviderRow } from "./coding-models-provider-row";
import { ProviderDetails, type DetailsTab } from "./coding-models-details";
import { type ProviderActions } from "./coding-models-actions";
import { providerStatus } from "./coding-models-status";
import {
	catalogForProvider,
	errorText,
	hasOwnCredential,
	offersCodingWork,
} from "./coding-models-shared";
import { SpendLimitDialog } from "./coding-models-usage-tab";
import { CodingWorkDialog } from "./coding-models-coding-work-dialog";
import { RemoveProviderDialog } from "./coding-models-remove-dialog";
import { CodingModelRouting } from "./coding-model-routing";
import { ProvidersStatusSummary } from "./coding-models-status-summary";
import type { CodingModels } from "./use-coding-models";

export function CodingModelsList({
	models,
	toolbar,
	onReplace,
}: {
	models: CodingModels;
	toolbar: ReactNode;
	onReplace: (id: string, provider: RunnerProvider) => void;
}) {
	const {
		policy,
		policyQuery,
		healthQuery,
		chatCatalog,
		catalogQuery,
		catalogModels,
		canEdit,
		message,
		setMessage,
		test,
		runTest,
		listed,
		providers,
		summaries,
		commit,
		save,
		spendFor,
		checkFor,
		spendQuery,
		keyFor,
		remove,
		removalPreview,
		refreshModels,
	} = models;
	// Each overlay keeps its provider id after closing, so its content stays
	// in place during the exit animation.
	const [details, setDetails] = useState<{
		id: string | null;
		open: boolean;
		tab: DetailsTab;
	}>(() => {
		const id = new URLSearchParams(globalThis.location?.search).get("provider");
		return { id, open: Boolean(id), tab: id ? "usage" : "overview" };
	});
	const [limitFor, setLimitFor] = useState<{
		id: string | null;
		open: boolean;
	}>({ id: null, open: false });
	const [removing, setRemoving] = useState<{
		id: string | null;
		open: boolean;
	}>({ id: null, open: false });
	const [confirmedUses, setConfirmedUses] = useState<ReadonlySet<string>>(
		() => new Set(),
	);
	const [codingWorkFor, setCodingWorkFor] = useState<{
		id: string | null;
		open: boolean;
	}>({ id: null, open: false });
	const ordered = orderedProviders(providers, policy.sourceOrder);
	const openDetails = (id: string, tab: DetailsTab = "overview") =>
		setDetails({ id, open: true, tab });
	const actionsFor = (
		id: string,
		provider: RunnerProvider,
		index: number,
	): ProviderActions => ({
		onDetails: () => openDetails(id),
		onTest: hasOwnCredential(provider)
			? () => {
					openDetails(id);
					runTest(id);
				}
			: undefined,
		onReplace: hasOwnCredential(provider)
			? () => onReplace(id, provider)
			: undefined,
		onLimit: hasOwnCredential(provider)
			? () => setLimitFor({ id, open: true })
			: undefined,
		onCodingWork: offersCodingWork(provider)
			? () =>
					provider.useForCodingWork
						? commit(() => setProviderUseForCodingWork(policy, id, false))
						: setCodingWorkFor({ id, open: true })
			: undefined,
		onMove:
			listed[id] !== undefined
				? (direction) =>
						commit(() => moveSource(policy, providers, id, direction))
				: undefined,
		canMoveUp: index > 0,
		canMoveDown: index < ordered.length - 1,
		onRemove: canRemove(id, provider, listed)
			? () => {
					setConfirmedUses(new Set());
					setRemoving({ id, open: true });
					removalPreview.mutate(id);
				}
			: undefined,
	});

	// The details sheet uses the same controls and status as the corresponding row.
	const rows = ordered.map(([id, provider], index) => {
		const spend = spendFor(id);
		const incomplete = spendQuery.data?.continuation?.some(
			(part) =>
				part.section === "providers" &&
				(!part.providerId || part.providerId === id),
		);
		return {
			id,
			provider,
			status: providerStatus(provider, summaries.get(id), spend, checkFor(id)),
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
			actions: actionsFor(id, provider, index),
		};
	});
	const selected = rows.find(({ id }) => id === details.id);
	// Runner-reported model servers arrive with the health read, so wait for it.
	const unknownLinkedId =
		details.open && details.id && !selected && !healthQuery.isPending
			? details.id
			: null;
	const limitProvider = limitFor.id ? providers[limitFor.id] : undefined;
	const removingProvider = removing.id ? providers[removing.id] : undefined;
	const removalUses =
		removing.id &&
		removalPreview.data?.id === removing.id &&
		chatCatalog.isSuccess &&
		healthQuery.isSuccess
			? providerRemovalUses({
					id: removing.id,
					policy,
					chatCatalog: chatCatalog.data,
					work: removalPreview.data.work,
					machines: summaries.get(removing.id)?.machines ?? [],
				})
			: null;
	const removalReady =
		canEdit &&
		!save.isPending &&
		!policyQuery.isFetching &&
		!chatCatalog.isFetching &&
		!healthQuery.isFetching &&
		policyQuery.isSuccess &&
		removing.id !== null &&
		removingProvider !== undefined &&
		canRemove(removing.id, removingProvider, listed) &&
		removalUses?.every((use) => confirmedUses.has(use.key));
	const codingWorkProvider = codingWorkFor.id
		? providers[codingWorkFor.id]
		: undefined;

	return (
		<>
			<TabsContent value="providers" className="pt-3">
				<ListLayout toolbar={toolbar}>
					{unknownLinkedId && (
						<Alert
							variant="warning"
							action={
								<Button
									variant="ghost"
									size="sm"
									onClick={() =>
										setDetails((state) => ({ ...state, open: false }))
									}
								>
									Dismiss
								</Button>
							}
						>
							<AlertTitle>
								That provider is not in this organization's list
							</AlertTitle>
							<AlertDescription>
								No provider is named {unknownLinkedId}. The link may be old or
								mistyped.
							</AlertDescription>
						</Alert>
					)}
					{message && (
						<Alert variant="destructive">
							<AlertTitle>Not saved</AlertTitle>
							<AlertDescription>{message}</AlertDescription>
						</Alert>
					)}
					<ProvidersStatusSummary
						rows={rows.map(({ id, provider, status }) => ({
							id,
							name: provider.name,
							status,
						}))}
						onReview={(id) => openDetails(id)}
					/>
					<ListState
						query={policyQuery}
						label="providers"
						rowClassName="h-14"
						isEmpty={ordered.length === 0}
						empty={
							<ListEmpty
								title="No providers yet"
								description={
									canEdit
										? "Choose Add provider to add your key, your gateway, a subscription or a model on your Mac."
										: "Ask an organization owner or admin to add a provider."
								}
							/>
						}
					>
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
					</ListState>
					<CodingModelRouting
						policy={policy}
						canEdit={canEdit}
						busy={save.isPending}
						chatCatalog={chatCatalog}
						commit={commit}
					/>
				</ListLayout>
			</TabsContent>
			<Sheet
				open={details.open && Boolean(selected)}
				onOpenChange={(open) => setDetails((state) => ({ ...state, open }))}
			>
				<SheetContent size="2xl">
					{selected && (
						<ProviderDetails
							key={selected.id}
							{...selected}
							tab={details.tab}
							onTab={(tab) => setDetails((state) => ({ ...state, tab }))}
							live={summaries.get(selected.id)}
							keyHint={keyFor(selected.provider)}
							catalog={catalogForProvider(catalogModels, selected.provider)}
							catalogState={catalogQuery}
							test={test?.id === selected.id ? test : null}
							onHidden={(slugs, hidden) =>
								commit(() =>
									slugs.reduce(
										(next, slug) =>
											setModelHidden(next, selected.id, slug, hidden),
										policy,
									),
								)
							}
							onGoodAt={(slug, line) =>
								commit(() => setModelGoodAt(policy, selected.id, slug, line))
							}
							onEfforts={(efforts) =>
								commit(() => setProviderEfforts(policy, selected.id, efforts))
							}
							onLimitsAndPrices={(slug, values) =>
								commit(() =>
									setModelLimitsAndPrices(policy, selected.id, slug, values),
								)
							}
							onAddModels={(slugs) =>
								commit(() => {
									if (!listed[selected.id])
										throw new Error(
											"Turn on the provider before adding models.",
										);
									return slugs.reduce(
										(next, slug) => addCustomModel(next, selected.id, slug),
										policy,
									);
								})
							}
							onRefreshModels={
								selected.provider.gateway ||
								canListProviderKeyModels(selected.provider.apiKey?.vendor)
									? () => refreshModels(selected.id)
									: undefined
							}
						/>
					)}
				</SheetContent>
			</Sheet>
			<SpendLimitDialog
				open={limitFor.open}
				onOpenChange={(open) => setLimitFor((state) => ({ ...state, open }))}
				providerId={limitFor.id}
				provider={limitProvider}
				busy={save.isPending}
				onSave={(limit) => {
					if (!limitFor.id) return;
					const id = limitFor.id;
					setLimitFor((state) => ({ ...state, open: false }));
					commit(() => setProviderSpendLimit(policy, id, limit));
				}}
			/>
			<RemoveProviderDialog
				open={removing.open}
				onOpenChange={(open) => setRemoving((state) => ({ ...state, open }))}

				provider={removingProvider}
				uses={removalUses}
				confirmedUses={confirmedUses}
				checking={removalPreview.isPending}
				ready={Boolean(removalReady)}
				failed={
					removalPreview.isError ||
					chatCatalog.isError ||
					healthQuery.isError ||
					policyQuery.isError
				}
				onRetry={() => {
					if (!removing.id) return;
					setConfirmedUses(new Set());
					removalPreview.mutate(removing.id);
				}}
				onRemove={() => {
					const id = removing.id;
					if (!id || !removalReady) return;
					if (details.id === id)
						setDetails((state) => ({ ...state, open: false }));
					remove(id).catch((error) => setMessage(errorText(error)));
				}}
				onConfirmUse={(key, checked) =>
					setConfirmedUses((previous) => {
						const next = new Set(previous);
						if (checked) next.add(key);
						else next.delete(key);
						return next;
					})
				}
			/>
			<CodingWorkDialog
				open={codingWorkFor.open}
				onOpenChange={(open) =>
					setCodingWorkFor((state) => ({ ...state, open }))
				}
				name={codingWorkProvider?.name}
				busy={save.isPending}
				onConfirm={() => {
					const id = codingWorkFor.id;
					if (id) commit(() => setProviderUseForCodingWork(policy, id, true));
				}}
			/>
		</>
	);
}

/**
 * Your own keys and gateways, and providers the organization added itself.
 * Tedix's built-in sources and model servers runners report are turned off
 * instead.
 */
function canRemove(
	id: string,
	provider: RunnerProvider,
	listed: RunnerProviders,
) {
	if (!listed[id] || provider.kind === "tedix_included") return false;
	return hasOwnCredential(provider) || !platformRunnerPolicy.providers?.[id];
}
