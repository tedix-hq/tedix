import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuLabel,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";

import { Star } from "@phosphor-icons/react";
import type { ModelCatalogModel } from "@tedix/api-contract/schemas/model-catalog-projection";

type PickerModel = Pick<
	ModelCatalogModel,
	"ref" | "label" | "modelId" | "presentation"
>;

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
}: {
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
	const favoriteChoices = choices.filter((model) =>
		favorites.includes(model.ref),
	);
	const otherChoices = choices.filter(
		(model) => !favorites.includes(model.ref),
	);
	const renderChoice = (model: PickerModel) => {
		const starred = favorites.includes(model.ref);
		const name = model.presentation?.displayName ?? model.label;
		return (
			<DropdownMenuRadioItem
				closeOnClick
				key={model.ref}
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
				</span>
				{onToggleFavorite && (
					<button
						type="button"
						aria-label={
							starred
								? `Remove ${name} from favourites`
								: `Add ${name} to favourites`
						}
						aria-pressed={starred}
						className="inline-flex items-center"
						onPointerDown={(event) => event.stopPropagation()}
						onClick={(event) => {
							event.preventDefault();
							event.stopPropagation();
							onToggleFavorite(model.ref);
						}}
					>
						<Star weight={starred ? "fill" : "regular"} size={14} />
					</button>
				)}
				<DropdownMenuRadioItemIndicator />
			</DropdownMenuRadioItem>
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
		<DropdownMenu>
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
			<DropdownMenuContent>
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
					{unavailable.map((model) => (
						<DropdownMenuRadioItem
							key={model.ref}
							value={model.ref}
							disabled
							title={model.modelId}
						>
							<span className="flex min-w-0 flex-col whitespace-normal [overflow-wrap:anywhere]">
								<span>
									{model.presentation?.displayName ?? model.label} (unavailable)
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
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
