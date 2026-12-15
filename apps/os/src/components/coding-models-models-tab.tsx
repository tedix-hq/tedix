import { GoodAtPopover, LimitsAndPricesPopover } from "./coding-models-editors";
import type { RunnerProviderModel } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import {
	formatContextTokens,
	indexModelsDev,
	modelsDevModelIdForApiKey,
} from "@tedix/api-contract/utils/models-dev";
import { useId, useMemo, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Input } from "@/components/kumo/input";
import { SearchInput } from "@/components/kumo/search-input";
import { Switch } from "@/components/kumo/switch";
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@/components/kumo/table";
import { Text } from "@/components/kumo/text";
import { WithTooltip } from "@/components/kumo/tooltip";
import { ListEmpty } from "@/components/list-state";
import { formatUsd } from "@/lib/format";
import { modelSearch } from "@/lib/model-selection";
import { type ModelLimitsAndPrices } from "@/lib/runner-policy-provider-edits";
import { type ProviderSummary } from "@/lib/runner-policy-providers-read";
import {
	MoreInfo,
	errorText,
	offersCodingWork,
	providerUse,
	type QueryState,
} from "./coding-models-shared";

/** Models listed in the details table before "Show more". */
const MODELS_SHOWN = 50;

/** "$3.00 / $15.00" per 1M tokens, input then output. */
function shortPrice(
	model:
		| Pick<ModelsDevModel, "inputUsdPerMillion" | "outputUsdPerMillion">
		| undefined,
) {
	if (
		!model ||
		model.inputUsdPerMillion === null ||
		model.outputUsdPerMillion === null
	)
		return null;
	return `${formatUsd(model.inputUsdPerMillion)} / ${formatUsd(model.outputUsdPerMillion)}`;
}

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
	const [refresh, setRefresh] = useState<{
		running: boolean;
		text?: string;
		error?: boolean;
	}>({ running: false });
	const [filter, setFilter] = useState("");
	const [shown, setShown] = useState(MODELS_SHOWN);
	const [selected, setSelected] = useState<Set<string>>(new Set());
	const [newModel, setNewModel] = useState("");
	const [alreadyListed, setAlreadyListed] = useState(false);
	const alreadyListedId = useId();
	const details = useMemo(() => indexModelsDev(catalog), [catalog]);
	const catalogProvider = catalog[0]?.provider ?? "";
	const key = provider.apiKey;
	const deployment =
		key?.vendor === "azure-openai" ? key.deployment : undefined;
	const catalogModelFor = (slug: string) =>
		details.get(catalogProvider, modelsDevModelIdForApiKey(key, slug));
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
	const allVisibleSelected =
		visible.length > 0 && visible.every((slug) => selected.has(slug));
	const someVisibleSelected = visible.some((slug) => selected.has(slug));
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
		offersCodingWork(provider) || providerUse(provider) !== "Chat";
	return (
		<div className="grid gap-3">
			<div className="flex flex-wrap items-center gap-2">
				<SearchInput
					containerClassName="min-w-0 flex-1 sm:max-w-72"
					aria-label={`Search ${provider.name} models`}
					placeholder={`Search ${slugs.length} ${slugs.length === 1 ? "model" : "models"}`}
					value={filter}
					onChange={(event) => {
						setFilter(event.target.value);
						setShown(MODELS_SHOWN);
						setSelected(new Set());
					}}
				/>
				{canEdit && onRefreshModels && (
					<Button
						size="sm"
						variant="outline"
						disabled={busy || refresh.running}
						onClick={() => {
							setRefresh({ running: true });
							onRefreshModels()
								.then((text) => setRefresh({ running: false, text }))
								.catch((error) =>
									setRefresh({
										running: false,
										text: errorText(error),
										error: true,
									}),
								);
						}}
					>
						{refresh.running ? "Refreshing…" : "Refresh models"}
					</Button>
				)}
				<Text role="caption" tone="secondary" className="ms-auto">
					{shownCount} of {slugs.length} on
				</Text>
			</div>
			{refresh.text && (
				<Text
					role="caption"
					tone={refresh.error ? "error" : "secondary"}
					aria-live="polite"
				>
					{refresh.text}
				</Text>
			)}
			{catalogState.isPending && (
				<Text role="caption" tone="secondary">
					Loading model details from models.dev…
				</Text>
			)}
			{catalogState.isError && (
				<Text role="caption" tone="secondary">
					Model details from models.dev are unavailable. The models below still
					work.
				</Text>
			)}
			{canEdit && selected.size > 0 && (
				<div
					role="toolbar"
					aria-label="Selected models"
					className="flex flex-wrap items-center gap-2 rounded-lg bg-kumo-recessed px-3 py-2"
				>
					<Text as="span" role="caption">
						{selected.size} selected
					</Text>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => {
							onHidden([...selected], false);
							setSelected(new Set());
						}}
					>
						Turn on
					</Button>
					<Button
						size="sm"
						variant="outline"
						disabled={busy}
						onClick={() => {
							onHidden([...selected], true);
							setSelected(new Set());
						}}
					>
						Turn off
					</Button>
					<Button
						size="sm"
						variant="ghost"
						className="ms-auto"
						onClick={() => setSelected(new Set())}
					>
						Clear
					</Button>
				</div>
			)}
			{slugs.length === 0 ? (
				<ListEmpty
					title="No models yet"
					description={
						canEdit
							? "Add one by its id below, or start a runner on a Mac that reports them."
							: "Start a runner on a Mac that reports them, or ask an owner to add one."
					}
				/>
			) : matching.length === 0 ? (
				<Text role="caption" tone="secondary">
					No models match “{filter.trim()}”.
				</Text>
			) : (
				// Keep horizontal table gestures and mouse presses out of the
				// drawer's pointer capture while allowing vertical touch swipes.
				<Table
					scrollLabel={`${provider.name} models`}
					data-base-ui-swipe-ignore="x"
				>
					<TableHeader>
						<TableRow>
							{canEdit && (
								<TableHead className="w-8">
									<Checkbox
										aria-label="Select all models shown"
										checked={allVisibleSelected}
										indeterminate={someVisibleSelected && !allVisibleSelected}
										onCheckedChange={(checked) =>
											setSelected((current) => {
												const next = new Set(current);
												for (const slug of visible)
													if (checked) next.add(slug);
													else next.delete(slug);
												return next;
											})
										}
									/>
								</TableHead>
							)}
							<TableHead>Model</TableHead>
							<TableHead className="max-sm:hidden">Context</TableHead>
							<TableHead>
								<span className="inline-flex items-center gap-1">
									Price per 1M
									<MoreInfo label="Where prices come from">
										Input / output price in US dollars per million tokens, from
										models.dev or the imported configuration. Your provider
										decides what you pay.
									</MoreInfo>
								</span>
							</TableHead>
							<TableHead className="w-14 text-end">On</TableHead>
						</TableRow>
					</TableHeader>
					<TableBody>
						{visible.map((slug) => (
							<ModelRow
								key={slug}
								providerName={provider.name}
								slug={slug}
								info={catalogModelFor(slug)}
								retired={
									slug in provider.models &&
									// An Azure deployment named by the organization is not a
									// models.dev id unless its base model is set.
									(key?.vendor !== "azure-openai" ||
										slug !== deployment ||
										Boolean(key.baseModel)) &&
									details.isRetired(
										catalogProvider,
										modelsDevModelIdForApiKey(key, slug),
									)
								}
								model={provider.models[slug] ?? {}}
								reported={reported.has(slug)}
								forCoding={forCoding}
								selected={selected.has(slug)}
								onSelect={canEdit ? (on) => toggle(slug, on) : undefined}
								canEdit={canEdit}
								busy={busy}
								onHidden={(hidden) => onHidden([slug], hidden)}
								onGoodAt={(line) => onGoodAt(slug, line)}
								onLimitsAndPrices={
									provider.kind === "gateway" &&
									Object.hasOwn(provider.models, slug)
										? (values) => onLimitsAndPrices(slug, values)
										: undefined
								}
							/>
						))}
					</TableBody>
				</Table>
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
				<form
					className="grid gap-1"
					onSubmit={async (event) => {
						event.preventDefault();
						const slug = newModel.trim();
						if (busy || !slug) return;
						if (slugs.includes(slug)) {
							setAlreadyListed(true);
							return;
						}
						setAlreadyListed(false);
						if (await onAddModels([slug])) {
							setNewModel((current) => (current === newModel ? "" : current));
						}
					}}
				>
					<div className="flex items-center gap-2">
						<Input
							size="sm"
							className="min-w-0 flex-1 sm:max-w-72"
							aria-label={`Add a ${provider.name} model by id`}
							aria-invalid={alreadyListed || undefined}
							aria-describedby={alreadyListed ? alreadyListedId : undefined}
							placeholder="Add a model by id"
							value={newModel}
							onChange={(event) => {
								setNewModel(event.target.value);
								setAlreadyListed(false);
							}}
						/>
						<Button
							type="submit"
							size="sm"
							variant="outline"
							disabled={busy || !newModel.trim()}
						>
							Add model
						</Button>
					</div>
					<div id={alreadyListedId} aria-live="polite">
						{alreadyListed && (
							<Text role="caption" tone="error">
								Already listed
							</Text>
						)}
					</div>
				</form>
			)}
		</div>
	);
}

function ModelRow({
	providerName,
	slug,
	info,
	retired,
	model,
	reported,
	forCoding,
	selected,
	onSelect,
	canEdit,
	busy,
	onHidden,
	onGoodAt,
	onLimitsAndPrices,
}: {
	providerName: string;
	slug: string;
	/** What models.dev lists for this model, when it lists it. */
	info: ModelsDevModel | undefined;
	/** models.dev lists this vendor's models but no longer this one. */
	retired?: boolean;
	model: RunnerProviderModel;
	reported: boolean;
	/** Coding Work can run on this provider's models. */
	forCoding: boolean;
	selected: boolean;
	onSelect?: (on: boolean) => void;
	canEdit: boolean;
	busy: boolean;
	onHidden: (hidden: boolean) => void;
	onGoodAt: (line: string) => void;
	onLimitsAndPrices?: (values: ModelLimitsAndPrices) => void;
}) {
	const name = model.name ?? info?.name ?? slug;
	const listedPrice = shortPrice(info);
	const savedPrice = shortPrice({
		inputUsdPerMillion: model.cost?.input ?? null,
		outputUsdPerMillion: model.cost?.output ?? null,
	});
	// Gateway estimates use the complete catalog pair before a saved pair.
	const price = onLimitsAndPrices
		? (listedPrice ?? savedPrice)
		: (savedPrice ?? listedPrice);
	return (
		<TableRow data-state={selected ? "selected" : undefined}>
			{onSelect && (
				<TableCell className="w-8">
					<Checkbox
						aria-label={`Select ${name}`}
						checked={selected}
						onCheckedChange={(checked) => onSelect(checked === true)}
					/>
				</TableCell>
			)}
			<TableCell className="min-w-48 whitespace-normal">
				<span className="flex flex-wrap items-center gap-1.5">
					<Text as="span" weight="medium">
						{name}
					</Text>
					{info?.reasoning && <Badge variant="outline">Reasoning</Badge>}
					{info?.toolCall && (
						<Badge variant="outline" title="Can call tools">
							Tools
						</Badge>
					)}
					{info?.imageInput && (
						<Badge variant="outline" title="Accepts images as input">
							Images
						</Badge>
					)}
					{info?.fileInput && (
						<Badge variant="outline" title="Accepts files as input">
							Files
						</Badge>
					)}
					{forCoding && !model.hidden && info?.toolCall === false && (
						<WithTooltip label="models.dev says this model cannot call tools, so coding Work cannot use it. Turn it off so runs do not pick it.">
							<span className="inline-flex cursor-default">
								<Badge variant="warning">No tool calls</Badge>
							</span>
						</WithTooltip>
					)}
					{info && info.reasoningEfforts.length > 0 && (
						<Badge variant="outline">
							Effort ({info.reasoningEfforts.join(", ")})
						</Badge>
					)}
					{retired && (
						<WithTooltip label="models.dev no longer lists this model, so its vendor may have retired it. Calls to it may fail.">
							<span className="inline-flex cursor-default">
								<Badge variant="warning">Retired?</Badge>
							</span>
						</WithTooltip>
					)}
					{model.goodAt && (
						<WithTooltip label={`Good at: ${model.goodAt}`}>
							<span className="inline-flex cursor-default">
								<Badge variant="success">Recommended</Badge>
							</span>
						</WithTooltip>
					)}
					{reported && (
						<WithTooltip label="A runner reports this model on its machine.">
							<span className="inline-flex cursor-default">
								<Badge variant="secondary">Reported</Badge>
							</span>
						</WithTooltip>
					)}
					{canEdit && (
						<GoodAtPopover
							name={name}
							saved={model.goodAt ?? ""}
							busy={busy}
							onSave={onGoodAt}
						/>
					)}
					{canEdit && !listedPrice && onLimitsAndPrices && (
						<LimitsAndPricesPopover
							name={name}
							saved={model}
							busy={busy}
							onSave={onLimitsAndPrices}
						/>
					)}
				</span>
				{name !== slug && (
					<Text
						as="span"
						role="caption"
						tone="mono-secondary"
						className="block break-all"
					>
						{slug}
					</Text>
				)}
			</TableCell>
			<TableCell className="max-sm:hidden">
				<Text as="span" role="caption" tone="secondary">
					{formatContextTokens(
						model.limit?.context ?? info?.contextTokens ?? null,
					)?.replace(" context", "") ?? "—"}
				</Text>
			</TableCell>
			<TableCell>
				<Text
					as="span"
					role="caption"
					tone="secondary"
					className="tabular-nums"
				>
					{price ?? "—"}
				</Text>
			</TableCell>
			<TableCell className="text-end">
				<Switch
					aria-label={`Show ${name} for ${providerName}`}
					checked={!model.hidden}
					disabled={!canEdit || busy}
					onCheckedChange={(checked) => onHidden(checked !== true)}
				/>
			</TableCell>
		</TableRow>
	);
}
