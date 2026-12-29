import { chatModelFilter } from "@/lib/model-selection";
import { formatCount } from "@/lib/format";
import { isLocalSession } from "@/lib/local-inference";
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
	formatContextTokens,
	formatModelsDevPrice,
	indexModelsDev,
} from "@tedix/api-contract/utils/models-dev";
import { type ReactNode, useMemo, useState } from "react";

type PickerModel = Pick<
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
	Partial<Pick<ModelCatalogModel, "provider" | "payer">> & {
		/** Whether its replies run on the person's own AI or on Tedix credits. */
		ownAi?: boolean;
	};

/** Credits for a model paid with credits; the provider's own price otherwise. */
function modelPrice(
	model: PickerModel,
	listed: ModelsDevModel | undefined,
): string | null {
	if (!isLocalSession() && !(model.ownAi ?? runsOnOwnAi(model.ref, model)))
		return model.creditPrice
			? `${formatCount(model.creditPrice.inputPerMillion)} in / ${formatCount(model.creditPrice.outputPerMillion)} out credits per 1M tokens`
			: null;
	const price =
		(listed && formatModelsDevPrice(listed)) ??
		(model.gatewayPrice ? formatModelsDevPrice(model.gatewayPrice) : null);
	return price && `Provider’s price: ${price}`;
}

function modelFacts(
	model: PickerModel,
	listed: ModelsDevModel | undefined,
): string | null {
	const facts = [
		formatContextTokens(model.contextTokens ?? listed?.contextTokens ?? null),
		modelPrice(model, listed),
	]
		.filter((fact) => fact !== null)
		.join(" · ");
	return facts || null;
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
	onToggleFavorite,
	catalog = [],
	disabled = false,
	formatLabel,
	extraRefs = [],
	onToggle,
	emptyLabel = "Auto",
	footer,
}: {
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
		? `${extraRefs.length + 1} models`
		: (selected?.presentation?.displayName ?? selected?.label ?? emptyLabel);
	const [query, setQuery] = useState("");
	const matches = chatModelFilter(query);
	const visibleUnavailable = unavailable.filter(matches);
	const starredRefs = new Set(favorites);
	const favoriteChoices: PickerModel[] = [];
	const otherChoices: PickerModel[] = [];
	for (const model of choices) {
		if (!matches(model)) continue;
		if (starredRefs.has(model.ref)) favoriteChoices.push(model);
		else otherChoices.push(model);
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
		const facts = modelFacts(
			model,
			details.get(source.provider ?? "", source.modelId),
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
					className="min-w-0 flex-1"
					value={model.ref}
					title={model.modelId}
				>
					<span className="grid min-w-0 flex-1">
						<span className="truncate">
							{name}
							{unavailable && " (unavailable)"}
							{extraRefs.includes(model.ref) && " · also asked"}
						</span>
						{[model.presentation?.note, facts, model.reason].map(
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
								? `Do not also ask ${name}`
								: `Also ask ${name}`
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
			size="sm"
			variant="ghost"
			className="workspace-chat-meta-button"
			data-chat-model-picker=""
			disabled={inactive}
			aria-label={`Model: ${label}`}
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
							{favoriteChoices.length > 0 && (
								<DropdownMenuGroup>
									<DropdownMenuLabel>Favorites</DropdownMenuLabel>
									{favoriteChoices.map(renderChoice)}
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
									{(favoriteChoices.length > 0 || byPayer[0]?.[0]) &&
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
					{onToggle && (
						<span className="px-2 py-1 text-kumo-subtle type-tedix-caption">
							<span className="coarse:hidden">Shift-click</span>
							<span className="hidden coarse:inline">Tap +</span> to ask several
							models, each in its own chat.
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
