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

import { Star } from "@phosphor-icons/react";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";
import type { ModelsDevModel } from "@tedix/api-contract/schemas/models-dev";
import {
	formatContextTokens,
	formatModelsDevPrice,
} from "@tedix/api-contract/utils/models-dev";
import { useState } from "react";

type PickerModel = Pick<
	ModelCatalogModel,
	"ref" | "label" | "modelId" | "presentation"
> &
	Partial<Pick<ModelCatalogModel, "provider">>;

/** Bedrock names regional inference profiles "us.anthropic..."; models.dev omits the region. */
const BEDROCK_REGION_PREFIX = /^(?:us|eu|apac|global|us-gov|jp|au)\./;

/** "200K context · $3 in / $15 out per 1M tokens", with only what models.dev lists. */
function modelFacts(
	model: PickerModel,
	catalog: readonly ModelsDevModel[],
): string | null {
	if (!model.provider) return null;
	const ids = [model.modelId, model.modelId.replace(BEDROCK_REGION_PREFIX, "")];
	const listed = catalog.find(
		(entry) => entry.provider === model.provider && ids.includes(entry.modelId),
	);
	if (!listed) return null;
	const facts = [
		formatContextTokens(listed.contextTokens),
		formatModelsDevPrice(listed),
	]
		.filter((fact) => fact !== null)
		.join(" · ");
	return facts || null;
}

function matchesQuery(model: PickerModel, query: string): boolean {
	const words = query.toLowerCase().split(/\s+/).filter(Boolean);
	if (words.length === 0) return true;
	const haystack = [
		model.presentation?.displayName,
		model.label,
		model.modelId,
		model.provider,
		model.presentation?.note,
	]
		.join(" ")
		.toLowerCase();
	return words.every((word) => haystack.includes(word));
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
}: {
	/** models.dev models; each row shows its context size and price when listed. */
	catalog?: readonly ModelsDevModel[];
	/** Refs this person starred; they are listed first under "Favourites". */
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
	const selected = models.find((model) => model.ref === selectedRef);
	const label =
		selected?.presentation?.displayName ?? selected?.label ?? "Auto";
	const [query, setQuery] = useState("");
	const visibleChoices = choices.filter((model) => matchesQuery(model, query));
	const visibleUnavailable = unavailable.filter((model) =>
		matchesQuery(model, query),
	);
	const favoriteChoices = visibleChoices.filter((model) =>
		favorites.includes(model.ref),
	);
	const otherChoices = visibleChoices.filter(
		(model) => !favorites.includes(model.ref),
	);
	const renderChoice = (model: PickerModel) => {
		const starred = favorites.includes(model.ref);
		const name = model.presentation?.displayName ?? model.label;
		const facts = modelFacts(model, catalog);
		return (
			<div key={model.ref} className="flex min-w-0">
				<DropdownMenuRadioItem
					closeOnClick
					className="min-w-0 flex-1"
					value={model.ref}
					title={model.modelId}
				>
					<span className="grid min-w-0 flex-1">
						<span className="truncate">{name}</span>
						{model.presentation?.note && (
							<span className="whitespace-normal [overflow-wrap:anywhere] type-tedix-caption text-kumo-subtle">
								{model.presentation.note}
							</span>
						)}
						{facts && (
							<span className="whitespace-normal [overflow-wrap:anywhere] type-tedix-caption text-kumo-subtle">
								{facts}
							</span>
						)}
					</span>
					<DropdownMenuRadioItemIndicator />
				</DropdownMenuRadioItem>
				{onToggleFavorite && (
					<DropdownMenuItem
						aria-label={
							starred
								? `Remove ${name} from favourites`
								: `Add ${name} to favourites`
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
	if (choices.length === 0 && unavailable.length === 0) {
		return (
			<Button
				type="button"
				size="sm"
				variant="ghost"
				className="chat-composer-picker"
				disabled
				aria-label={`Model: ${label}`}
				title={selected?.modelId ?? "Your organization picks the model"}
			>
				<span className="truncate">{label}</span>
			</Button>
		);
	}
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
				<DropdownMenuTrigger
					render={
						<Button
							type="button"
							size="sm"
							variant="ghost"
							className="chat-composer-picker"
							aria-label={`Model: ${label}`}
							title={selected?.modelId}
						>
							<span className="truncate">{label}</span>
						</Button>
					}
				/>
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
									<DropdownMenuLabel>Favourites</DropdownMenuLabel>
									{favoriteChoices.map(renderChoice)}
								</DropdownMenuGroup>
							)}
							{favoriteChoices.length > 0 && otherChoices.length > 0 && (
								<DropdownMenuLabel>All models</DropdownMenuLabel>
							)}
							{otherChoices.map(renderChoice)}
							{visibleUnavailable.map((model) => (
								<DropdownMenuRadioItem
									key={model.ref}
									value={model.ref}
									disabled
									title={model.modelId}
								>
									<span className="flex min-w-0 flex-col whitespace-normal [overflow-wrap:anywhere]">
										<span>
											{model.presentation?.displayName ?? model.label}{" "}
											(unavailable)
										</span>
										{model.presentation?.note && (
											<span className="type-tedix-caption text-kumo-subtle">
												{model.presentation.note}
											</span>
										)}
										<span className="type-tedix-caption text-kumo-subtle">
											{model.reason}
										</span>
									</span>
								</DropdownMenuRadioItem>
							))}
						</DropdownMenuRadioGroup>
					</DropdownMenuList>
					<DropdownMenuEmpty className="px-2 py-1.5 text-kumo-subtle type-tedix-control">
						No models match
					</DropdownMenuEmpty>
				</DropdownMenuContent>
			</DropdownMenu>
		</DropdownMenuFilterProvider>
	);
}
