import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import {
	indexModelsDev,
	modelsDevModelIdForApiKey,
} from "@tedix/api-contract/utils/models-dev";
import { useMemo, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ListEmpty } from "@/components/list-state";
import { modelSearch } from "@/lib/model-selection";
import { type ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import { AddModelForm } from "./coding-models-add-model-form";
import {
	ModelsFilterBar,
	ModelsSelectionToolbar,
} from "./coding-models-models-filter";
import { ModelsTable } from "./coding-models-models-table";
import {
	offersCodingWork,
	supportsChat,
	type QueryState,
} from "./coding-models-shared";

/** Models listed in the details table before "Show more". */
const MODELS_SHOWN = 50;

export function ModelsTab({
	provider,
	live,
	catalog,
	catalogState,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
	onLimitsAndPrices,
	onAddModels,
	onRefreshModels,
}: {
	provider: RunnerProvider;
	live: ProviderSummary | undefined;
	catalog: ModelsDevModel[];
	catalogState: QueryState;
	canEdit: boolean;
	busy: boolean;
	onHidden: (slugs: string[], hidden: boolean) => void;
	onGoodAt: (slug: string, line: string) => void;
	onLimitsAndPrices: (slug: string, values: ModelLimitsAndPrices) => void;
	onAddModels: (slugs: string[]) => Promise<boolean>;
	/** Gateways only: list the gateway's models again; resolves to a plain result line. */
	onRefreshModels?: () => Promise<string>;
}) {
	const [filter, setFilter] = useState("");
	const [shown, setShown] = useState(MODELS_SHOWN);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const details = useMemo(() => indexModelsDev(catalog), [catalog]);
	const catalogProvider = catalog[0]?.provider ?? "";
	const key = provider.apiKey;
	const deployment =
		key?.vendor === "azure-openai" ? key.deployment : undefined;
	const catalogModelFor = (slug: string) =>
		details.get(catalogProvider, modelsDevModelIdForApiKey(key, slug));
	const retiredFor = (slug: string) =>
		slug in provider.models &&
		// An Azure deployment named by the organization is not a
		// models.dev id unless its base model is set.
		(key?.vendor !== "azure-openai" ||
			slug !== deployment ||
			Boolean(key.baseModel)) &&
		details.isRetired(catalogProvider, modelsDevModelIdForApiKey(key, slug));
	const reported = new Set(live?.liveModels.map((m) => m.id) ?? []);
	// Models the policy lists, then models runners report, then the rest of the
	// models.dev list. A model a gateway reports that none of them know still gets a row.
	// Your own gateway offers chat only the models it lists.
	const slugs = [
		...new Set([
			...Object.keys(provider.models),
			...(deployment ? [deployment] : []),
			...reported,
			...(provider.kind === "gateway" ? [] : catalog.map((m) => m.modelId)),
		]),
	];
	const matches = modelSearch(filter);
	const matching = filter.trim()
		? slugs.filter((slug) =>
				matches(
					slug,
					provider.models[slug]?.name,
					catalogModelFor(slug)?.name,
					provider.name,
				),
			)
		: slugs;
	const visible = matching.slice(0, shown);
	const toggle = (slug: string, on: boolean) =>
		setSelected((current) => {
			const next = new Set(current);
			if (on) next.add(slug);
			else next.delete(slug);
			return next;
		});
	const shownCount = slugs.filter(
		(slug) => !provider.models[slug]?.hidden,
	).length;
	const forCoding =
		offersCodingWork(provider) ||
		Boolean(provider.executor) ||
		!supportsChat(provider);
	return (
		<div className="grid gap-3">
			<ModelsFilterBar
				providerName={provider.name}
				filter={filter}
				onFilter={(value) => {
					setFilter(value);
					setShown(MODELS_SHOWN);
					setSelected(new Set());
				}}
				total={slugs.length}
				shownCount={shownCount}
				canEdit={canEdit}
				busy={busy}
				catalogState={catalogState}
				onRefreshModels={onRefreshModels}
			/>
			{canEdit && selected.size > 0 && (
				<ModelsSelectionToolbar
					count={selected.size}
					busy={busy}
					onTurnOn={() => {
						onHidden([...selected], false);
						setSelected(new Set());
					}}
					onTurnOff={() => {
						onHidden([...selected], true);
						setSelected(new Set());
					}}
					onClear={() => setSelected(new Set())}
				/>
			)}
			{slugs.length === 0 ? (
				<ListEmpty
					title="No models yet"
					description={
						canEdit
							? "Add one by its id below, or connect a computer that reports them."
							: "Connect a computer that reports them, or ask an owner to add one."
					}
				/>
			) : matching.length === 0 ? (
				<Text role="caption" tone="secondary">
					No models match “{filter.trim()}”.
				</Text>
			) : (
				<ModelsTable
					provider={provider}
					visible={visible}
					infoFor={catalogModelFor}
					retiredFor={retiredFor}
					reported={reported}
					forCoding={forCoding}
					selected={selected}
					onToggle={toggle}
					onToggleVisible={(on) =>
						setSelected((current) => {
							const next = new Set(current);
							for (const slug of visible)
								if (on) next.add(slug);
								else next.delete(slug);
							return next;
						})
					}
					canEdit={canEdit}
					busy={busy}
					onHidden={onHidden}
					onGoodAt={onGoodAt}
					onLimitsAndPrices={onLimitsAndPrices}
				/>
			)}
			{matching.length > shown && (
				<div>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => setShown((count) => count + MODELS_SHOWN)}
					>
						Show more ({matching.length - shown} left)
					</Button>
				</div>
			)}
			{canEdit && (
				<AddModelForm
					providerName={provider.name}
					slugs={slugs}
					busy={busy}
					onAddModels={onAddModels}
				/>
			)}
		</div>
	);
}
