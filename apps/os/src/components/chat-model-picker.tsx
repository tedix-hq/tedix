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

import { CaretDown, Check, Plus, Star } from "@phosphor-icons/react";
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
}: {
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
	const [query, setQuery] = useState("");
	const matches = chatModelFilter(query);
	const visibleUnavailable = unavailable.filter(matches);
	const starredRefs = new Set(favorites);
	const favoriteChoices: PickerModel[] = [];
	const recentChoices = recents
		.filter((ref) => !starredRefs.has(ref))
		.flatMap((ref) => choices.filter((model) => model.ref === ref))
		.filter(matches)
		.slice(0, 3);
	const otherChoices: PickerModel[] = [];
	for (const model of choices) {
		if (!matches(model)) continue;
		if (starredRefs.has(model.ref)) favoriteChoices.push(model);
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
					title={[model.modelId, context].filter(Boolean).join(" · ")}
				>
					<span className="grid min-w-0 flex-1">
						<span className={cn("truncate", unavailable && "text-kumo-subtle")}>
							{name}
							{extraRefs.includes(model.ref) &&
								germanCopy(" · also asked", " · wird auch gefragt")}
							{model.ref === defaultRef && (
								<span className="text-kumo-subtle"> · Default</span>
							)}
						</span>
						{(unavailable
							? [model.reason, modelUse(model)]
							: [
									model.presentation?.note ?? modelUse(model),
									modelCost(model, listed),
								]
						).map(
							(line, index) =>
								line && (
									<span
										key={index}
										className="whitespace-normal [overflow-wrap:anywhere] type-tedix-caption text-kumo-subtle"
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
						className: "workspace-chat-meta-button",
						"aria-label": `Model: ${label}`,
					})}
			data-chat-model-picker=""
			disabled={inactive}
			title={selected?.modelId ?? "Your organization picks the model"}
		>
			<span className="truncate">
				{formatLabel ? formatLabel(label) : label}
			</span>
			{inactive ? null : <CaretDown aria-hidden size={14} />}
		</Button>
	);
	if (inactive) return trigger;
	return (
		<DropdownMenuFilterProvider
			filter={null}
			value={query}
			onValueChange={setQuery}
		>
			<DropdownMenu
				onOpenChange={(open) => {
					if (!open) setQuery("");
				}}
			>
				<DropdownMenuTrigger render={trigger} />
				<DropdownMenuContent className="flex w-80 max-w-[calc(100vw-1rem)] flex-col gap-1 overflow-hidden">
					<DropdownMenuFilterInput
						aria-label="Search models"
						clearLabel="Clear model search"
						placeholder="Search models…"
					/>
					<DropdownMenuList className="min-h-0 overflow-y-auto overscroll-contain max-h-[min(24rem,60dvh)]">
						{/* The administrator's catalog order, as in the workspace chat. */}
						<DropdownMenuRadioGroup
							value={selectedRef}
							onValueChange={(next) => {
								if (typeof next === "string") onSelect(next);
							}}
						>
							{defaultChoice && !query && (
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
								byPayer.map(([heading, group]) => (
									<DropdownMenuGroup key={heading}>
										<DropdownMenuLabel>{heading}</DropdownMenuLabel>
										{group.map(renderChoice)}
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
					{!query && (
						<span className="px-2 py-1 text-kumo-subtle type-tedix-caption">
							{choices.some((model) => model.ref === defaultRef) &&
								"Not sure? Keep the default. "}
							{!isLocalSession() &&
								choices.some(
									(model) => model.creditPrice && !paidByOwnAi(model),
								) &&
								"1M tokens is about 750,000 words read or written."}
						</span>
					)}
					{onToggle && (
						<span className="px-2 py-1 text-kumo-subtle type-tedix-caption">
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
						</span>
					)}
					<DropdownMenuEmpty className="px-2 py-1.5 text-kumo-subtle type-tedix-control">
						No models match
					</DropdownMenuEmpty>
				</DropdownMenuContent>
			</DropdownMenu>
		</DropdownMenuFilterProvider>
	);
}
