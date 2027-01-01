import { germanCopy } from "@/shared/os-copy-de";
import { chatModelFilter } from "@/lib/model-selection";
import { formatCount } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
import { cn } from "@/lib/utils";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuEmpty,
	DropdownMenuFilterInput,
	DropdownMenuFilterProvider,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuLabel,
	DropdownMenuList,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";

import { AppLogo } from "@/components/app-logo";
import { chatProviderName } from "@/lib/model-selection";
import {
	type ModelMaker,
	modelMaker,
	OWN_COMPUTER_MAKER,
} from "@/lib/model-maker";
import {
	CaretDown,
	Check,
	Desktop,
	Plus,
	Shapes,
	Star,
} from "@phosphor-icons/react";
import type { ModelReasoningEffort } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import {
	creditCostWord,
	modelUse,
} from "@tedix/api-contract/utils/model-guide";
import {
	formatContextTokens,
	formatModelsDevPrice,
	indexModelsDev,
} from "@tedix/api-contract/utils/models-dev";
import { type ReactNode, useMemo, useState } from "react";

export type PickerModel = Pick<
	ModelCatalogModel,
	| "ref"
	| "label"
	| "modelId"
	| "presentation"
	| "contextTokens"
	| "gatewayPrice"
	| "creditPrice"
	| "modelsDev"
> &
	Partial<
		Pick<
			ModelCatalogModel,
			"provider" | "payer" | "tier" | "governance" | "imageInput"
		>
	> & {
		/** Whether its replies run on the person's own AI or on Tedix credits. */
		ownAi?: boolean;
	};

/** How hard the chosen model thinks; set beside the models. */
export interface PickerEffort {
	options: readonly ModelReasoningEffort[];
	value?: ModelReasoningEffort;
	onSelect: (effort: ModelReasoningEffort | null) => void;
	/** The shown model is not paid with Tedix credits. */
	usesOwnAi?: boolean;
}

export const EFFORT_LABELS: Record<ModelReasoningEffort, string> = {
	none: "None",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Maximum",
};

/** Every group of the rail: what the person starred and used, then each maker. */
const ALL_MODELS = "all";

const paidByOwnAi = (model: PickerModel) =>
	model.ownAi ?? runsOnOwnAi(model.ref, model);

/** Who pays, and how much: in credits, or the provider's own price. */
export function modelCost(
	model: PickerModel,
	listed: ModelsDevModel | undefined,
): string | null {
	if (!isLocalSession() && !paidByOwnAi(model))
		return model.creditPrice
			? `${creditCostWord(model.creditPrice)} · ${formatCount(model.creditPrice.inputPerMillion)} in / ${formatCount(model.creditPrice.outputPerMillion)} out credits per 1M tokens`
			: "Uses Tedix credits · no price listed";
	const price =
		(listed && formatModelsDevPrice(listed)) ??
		(model.gatewayPrice ? formatModelsDevPrice(model.gatewayPrice) : null);
	return (
		[
			isLocalSession() ? null : "Runs on your own AI",
			price && `Provider’s price: ${price}`,
		]
			.filter(Boolean)
			.join(" · ") || null
	);
}

/**
 * The composer's model button always names what will answer. With nothing
 * to choose from it reads "Auto" and opens nothing: the organization picks.
 */
export function ChatModelPicker({
	models,
	choices,
	unavailable = [],
	selectedRef,
	onSelect,
	favorites = [],
	recents = [],
	defaultRef = null,
	defaultChoice,
	fieldId,
	describedBy,
	invalid,
	onToggleFavorite,
	catalog = [],
	disabled = false,
	formatLabel,
	extraRefs = [],
	onToggle,
	emptyLabel = "Auto",
	footer,
	effort,
}: {
	/** Shown beside the models, for the chosen one. */
	effort?: PickerEffort;
	/** Refs this person picked lately, newest first; listed after the favorites. */
	recents?: readonly string[];
	/** What answers when nobody picks; marked, for a person who is not sure. */
	defaultRef?: string | null;
	/** A choice of no model of its own; it selects "". */
	defaultChoice?: { label: string; note: string };
	/** Shows the button as a form field with this id. */
	fieldId?: string;
	describedBy?: string;
	invalid?: boolean;
	/** What the button reads while no model is chosen. */
	emptyLabel?: string;
	/** Shown after the models. */
	footer?: ReactNode;
	/** Further picks, each asked in a chat of its own. */
	extraRefs?: readonly string[];
	/** Shift-click: add or remove a further pick. */
	onToggle?: (ref: string) => void;
	disabled?: boolean;
	formatLabel?: (label: string) => string;
	/** models.dev models; each row shows its context size and price when listed. */
	catalog?: readonly ModelsDevModel[];
	/** Refs this person starred; they are listed first under "Favorites". */
	favorites?: readonly string[];
	onToggleFavorite?: (ref: string) => void;
	/** Models of a provider that cannot run now (for example over its spend limit), with why. */
	unavailable?: readonly (PickerModel & { reason: string })[];
	/** Every allowed model, so a kept but superseded choice still has a name. */
	models: readonly PickerModel[];
	/** The models a new selection may pick. */
	choices: readonly PickerModel[];
	selectedRef: string | null;
	onSelect: (ref: string) => void;
}) {
	const details = useMemo(() => indexModelsDev(catalog), [catalog]);
	const selected = models.find((model) => model.ref === selectedRef);
	const label = extraRefs.length
		? germanCopy(
				`${extraRefs.length + 1} models`,
				`${extraRefs.length + 1} Modelle`,
			)
		: (selected?.presentation?.displayName ??
			selected?.label ??
			(selectedRef === "" ? defaultChoice?.label : undefined) ??
			emptyLabel);
	const effortLabel = effort?.value ? EFFORT_LABELS[effort.value] : null;
	const [query, setQuery] = useState("");
	const [group, setGroup] = useState(ALL_MODELS);
	// The rail lists a maker once, in the order its first model is listed.
	const makers: ModelMaker[] = [];
	for (const model of [...choices, ...unavailable]) {
		const maker = modelMaker(model);
		if (!makers.some(({ id }) => id === maker.id)) makers.push(maker);
	}
	const rail = makers.length > 1;
	const typed = chatModelFilter(query);
	// Typing searches every maker; the rail narrows only an unsearched list.
	const matches = (model: PickerModel) =>
		typed(model) &&
		(query !== "" ||
			!rail ||
			group === ALL_MODELS ||
			modelMaker(model).id === group);
	const grouped = rail && group !== ALL_MODELS && query === "";
	const visibleUnavailable = unavailable.filter(matches);
	const starredRefs = new Set(favorites);
	const favoriteChoices: PickerModel[] = [];
	const recentChoices = (grouped ? [] : recents)
		.filter((ref) => !starredRefs.has(ref))
		.flatMap((ref) => choices.filter((model) => model.ref === ref))
		.filter(matches)
		.slice(0, 3);
	const otherChoices: PickerModel[] = [];
	for (const model of choices) {
		if (!matches(model)) continue;
		if (starredRefs.has(model.ref) && !grouped) favoriteChoices.push(model);
		else if (!recentChoices.includes(model)) otherChoices.push(model);
	}
	// Who pays comes before which model: own AI first, then Tedix credits.
	const byPayer = (
		[
			["Your own AI", otherChoices.filter(({ ownAi }) => ownAi === true)],
			[
				isLocalSession() ? "Workspace models" : "Uses Tedix credits",
				otherChoices.filter(({ ownAi }) => ownAi === false),
			],
		] as const
	).filter(([, group]) => group.length > 0);
	const renderChoice = (model: PickerModel & { reason?: string }) => {
		const unavailable = model.reason !== undefined;
		const starred = starredRefs.has(model.ref);
		const name = model.presentation?.displayName ?? model.label;
		const source = model.modelsDev ?? model;
		const listed = details.get(source.provider ?? "", source.modelId);
		const context = formatContextTokens(
			model.contextTokens ?? listed?.contextTokens ?? null,
		);
		const cost = modelCost(model, listed);
		const host =
			model.provider && !isLocalSession()
				? chatProviderName(model.provider)
				: null;
		return (
			<div key={model.ref} className="flex min-w-0">
				<DropdownMenuRadioItem
					closeOnClick
					onClick={(event) => {
						if (!onToggle || !event.shiftKey) return;
						// The menu stays open and the first pick stays.
						event.preventBaseUIHandler();
						if (model.ref !== selectedRef) onToggle(model.ref);
					}}
					disabled={unavailable}
					// The reason stays readable; only the name looks switched off.
					className="min-w-0 flex-1 data-disabled:opacity-100"
					value={model.ref}
					// The price in full: the row names only how it compares.
					title={[model.modelId, context, unavailable ? null : cost]
						.filter(Boolean)
						.join(" · ")}
				>
					<span className="grid min-w-0 flex-1">
						<span className="flex min-w-0 items-baseline gap-2">
							<span
								className={cn("truncate", unavailable && "text-kumo-subtle")}
							>
								{name}
								{extraRefs.includes(model.ref) &&
									germanCopy(" · also asked", " · wird auch gefragt")}
							</span>
							{model.ref === defaultRef && (
								<span className="shrink-0 type-tedix-caption text-kumo-subtle">
									Default
								</span>
							)}
							{!unavailable && (
								<span className="ml-auto shrink-0 type-tedix-caption text-kumo-subtle">
									{paidByOwnAi(model) || isLocalSession()
										? isLocalSession()
											? null
											: "Your own AI"
										: model.creditPrice
											? creditCostWord(model.creditPrice)
											: null}
								</span>
							)}
						</span>
						{(unavailable
							? [model.reason, modelUse(model)]
							: [
									[model.presentation?.note ?? modelUse(model), host]
										.filter(Boolean)
										.join(" · "),
									// A finger cannot hover: the price is the row's second line.
									cost,
								]
						).map(
							(line, index) =>
								line && (
									<span
										key={index}
										className={cn(
											"type-tedix-caption text-kumo-subtle",
											unavailable
												? "whitespace-normal [overflow-wrap:anywhere]"
												: index === 1
													? "hidden whitespace-normal coarse:block"
													: "truncate",
										)}
									>
										{line}
									</span>
								),
						)}
					</span>
					{!unavailable && <DropdownMenuRadioItemIndicator />}
				</DropdownMenuRadioItem>
				{!unavailable && onToggle && model.ref !== selectedRef && (
					// A finger has no Shift key.
					<DropdownMenuItem
						aria-label={
							extraRefs.includes(model.ref)
								? germanCopy(
										`Do not also ask ${name}`,
										`${name} nicht auch fragen`,
									)
								: germanCopy(`Also ask ${name}`, `${name} auch fragen`)
						}
						className="hidden min-w-11 shrink-0 justify-center coarse:flex"
						closeOnClick={false}
						onClick={() => onToggle(model.ref)}
					>
						{extraRefs.includes(model.ref) ? (
							<Check aria-hidden size={16} />
						) : (
							<Plus aria-hidden size={16} />
						)}
					</DropdownMenuItem>
				)}
				{!unavailable && onToggleFavorite && (
					<DropdownMenuItem
						aria-label={
							starred
								? `Remove ${name} from favorites`
								: `Add ${name} to favorites`
						}
						className="min-w-8 shrink-0 justify-center max-sm:min-w-11 coarse:min-w-11"
						onClick={() => onToggleFavorite(model.ref)}
					>
						<Star aria-hidden weight={starred ? "fill" : "regular"} size={16} />
					</DropdownMenuItem>
				)}
			</div>
		);
	};
	const inactive =
		disabled || (choices.length === 0 && unavailable.length === 0);
	const trigger = (
		<Button
			type="button"
			{...(fieldId
				? {
						id: fieldId,
						variant: "outline" as const,
						className: "w-full max-w-full justify-between",
						"aria-labelledby": `${fieldId}-label ${fieldId}`,
						"aria-describedby": describedBy,
						"aria-invalid": invalid || undefined,
					}
				: {
						size: "sm" as const,
						variant: "ghost" as const,
						className: "workspace-chat-meta-button workspace-chat-meta-model",
						"aria-label": `Model: ${[label, effortLabel].filter(Boolean).join(", ")}`,
					})}
			data-chat-model-picker=""
			disabled={inactive}
			title={selected?.modelId ?? "Your organization picks the model"}
		>
			<span className="truncate">
				{formatLabel ? formatLabel(label) : label}
				{effortLabel && !extraRefs.length ? (
					<span className="text-kumo-subtle"> · {effortLabel}</span>
				) : null}
			</span>
			{inactive ? null : <CaretDown aria-hidden size={14} />}
		</Button>
	);
	if (inactive) return trigger;
	const railButton = (id: string, name: string, icon: ReactNode) => (
		<DropdownMenuItem
			key={id}
			aria-label={name}
			aria-current={group === id && !query ? "true" : undefined}
			title={name}
			closeOnClick={false}
			data-chat-model-group={id}
			className={cn(
				"size-9 shrink-0 justify-center p-0 max-sm:size-11 coarse:size-11",
				group === id && !query && "bg-kumo-tint text-kumo-default",
			)}
			onClick={() => {
				setQuery("");
				setGroup(id);
			}}
		>
			{icon}
		</DropdownMenuItem>
	);
	const effortChoice = (value: ModelReasoningEffort | null, text: string) => (
		<DropdownMenuItem
			key={value ?? "default"}
			role="menuitemradio"
			aria-checked={(effort?.value ?? null) === value}
			closeOnClick={false}
			data-chat-effort-option={value ?? "default"}
			className="justify-between gap-2 max-sm:flex-none"
			onClick={() => effort?.onSelect(value)}
		>
			{text}
			{(effort?.value ?? null) === value && <Check aria-hidden size={14} />}
		</DropdownMenuItem>
	);
	return (
		<DropdownMenuFilterProvider
			filter={null}
			value={query}
			onValueChange={setQuery}
		>
			<DropdownMenu
				onOpenChange={(open) => {
					if (open) return;
					setQuery("");
					setGroup(ALL_MODELS);
				}}
			>
				<DropdownMenuTrigger render={trigger} />
				<DropdownMenuContent
					data-chat-model-menu=""
					className={cn(
						"flex max-w-[calc(100vw-1rem)] gap-0 overflow-hidden p-0 max-sm:flex-col",
						rail || effort ? "w-[36rem]" : "w-80",
						rail && effort && "w-[40rem]",
					)}
				>
					<div className="flex min-w-0 flex-1 flex-col gap-1 p-1.5">
						<DropdownMenuFilterInput
							aria-label="Search models"
							clearLabel="Clear model search"
							placeholder="Search models…"
						/>
						<DropdownMenuList className="min-h-0 overflow-y-auto overscroll-contain h-[min(22rem,50dvh)] max-sm:h-[min(18rem,40dvh)]">
							{/* The administrator's catalog order, as in the workspace chat. */}
							<DropdownMenuRadioGroup
								value={selectedRef}
								onValueChange={(next) => {
									if (typeof next === "string") onSelect(next);
								}}
							>
								{defaultChoice && !query && !grouped && (
									<DropdownMenuRadioItem closeOnClick value="">
										<span className="grid min-w-0 flex-1">
											<span>{defaultChoice.label}</span>
											<span className="whitespace-normal type-tedix-caption text-kumo-subtle">
												{defaultChoice.note}
											</span>
										</span>
										<DropdownMenuRadioItemIndicator />
									</DropdownMenuRadioItem>
								)}
								{favoriteChoices.length > 0 && (
									<DropdownMenuGroup>
										<DropdownMenuLabel>Favorites</DropdownMenuLabel>
										{favoriteChoices.map(renderChoice)}
									</DropdownMenuGroup>
								)}
								{recentChoices.length > 0 && (
									<DropdownMenuGroup>
										<DropdownMenuLabel>Recently used</DropdownMenuLabel>
										{recentChoices.map(renderChoice)}
									</DropdownMenuGroup>
								)}
								{byPayer.length > 1 ? (
									byPayer.map(([heading, list]) => (
										<DropdownMenuGroup key={heading}>
											<DropdownMenuLabel>{heading}</DropdownMenuLabel>
											{list.map(renderChoice)}
										</DropdownMenuGroup>
									))
								) : (
									<>
										{(favoriteChoices.length > 0 ||
											recentChoices.length > 0 ||
											byPayer[0]?.[0]) &&
											otherChoices.length > 0 && (
												<DropdownMenuLabel>
													{byPayer[0]?.[0] ?? "All models"}
												</DropdownMenuLabel>
											)}
										{otherChoices.map(renderChoice)}
									</>
								)}
								{footer}
								{visibleUnavailable.length > 0 && (
									<DropdownMenuLabel>Unavailable</DropdownMenuLabel>
								)}
								{visibleUnavailable.map(renderChoice)}
							</DropdownMenuRadioGroup>
						</DropdownMenuList>
						<DropdownMenuEmpty className="px-2 py-1.5 text-kumo-subtle type-tedix-control">
							No models match
						</DropdownMenuEmpty>
						{(!query || onToggle) && (
							<span className="px-2 py-1 text-kumo-subtle type-tedix-caption">
								{!query &&
									choices.some((model) => model.ref === defaultRef) &&
									"Not sure? Keep the default. "}
								{!query &&
									!isLocalSession() &&
									choices.some(
										(model) => model.creditPrice && !paidByOwnAi(model),
									) && (
										<span className="coarse:hidden">
											Hover a model for its price.{" "}
										</span>
									)}
								{onToggle && (
									<>
										<span className="coarse:hidden">
											{germanCopy(
												"Shift-click to ask several models, each in its own chat.",
												"Mit Umschalt-Klick fragst du mehrere Modelle, jedes in einem eigenen Chat.",
											)}
										</span>
										<span className="hidden coarse:inline">
											{germanCopy(
												"Tap + to ask several models, each in its own chat.",
												"Tippe auf +, um mehrere Modelle zu fragen, jedes in einem eigenen Chat.",
											)}
										</span>
									</>
								)}
							</span>
						)}
					</div>
					{effort && (
						<DropdownMenuGroup className="flex w-36 shrink-0 flex-col gap-0.5 border-l border-kumo-line p-1.5 max-sm:w-auto max-sm:border-t max-sm:border-l-0">
							<DropdownMenuLabel>Effort</DropdownMenuLabel>
							<div className="flex flex-col gap-0.5 max-sm:flex-row max-sm:flex-wrap">
								{effortChoice(null, "Default")}
								{effort.options.map((option) =>
									effortChoice(option, EFFORT_LABELS[option]),
								)}
							</div>
							<span className="mt-auto px-2 py-1 text-kumo-subtle type-tedix-caption max-sm:hidden">
								{isLocalSession()
									? "Higher effort can take longer."
									: effort.usesOwnAi
										? "Higher effort uses more of your own AI."
										: "Higher effort uses more credits."}
							</span>
						</DropdownMenuGroup>
					)}
					{rail && (
						// Last for the arrow keys, which reach the models first.
						<div
							role="group"
							aria-label="Show models from"
							className="order-first flex w-12 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-kumo-line p-1.5 max-sm:w-auto max-sm:flex-row max-sm:overflow-x-auto max-sm:border-r-0 max-sm:border-b"
						>
							{railButton(
								ALL_MODELS,
								"All models",
								<Star aria-hidden size={18} weight="fill" />,
							)}
							{makers.map((maker) =>
								railButton(
									maker.id,
									maker.name,
									maker.id === OWN_COMPUTER_MAKER.id ? (
										<Desktop aria-hidden size={18} />
									) : maker.domain ? (
										<AppLogo
											id={maker.id}
											name={maker.name}
											domain={maker.domain}
											size="sm"
											decorative
											className="size-6"
										/>
									) : (
										<Shapes aria-hidden size={18} />
									),
								),
							)}
						</div>
					)}
				</DropdownMenuContent>
			</DropdownMenu>
		</DropdownMenuFilterProvider>
	);
}
