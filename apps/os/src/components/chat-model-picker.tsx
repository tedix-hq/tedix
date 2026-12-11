import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuRadioGroup,
	DropdownMenuRadioItem,
	DropdownMenuRadioItemIndicator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";

type PickerModel = { ref: string; label: string };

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
}: {
	/** Models of a provider that cannot run now (for example over its spend limit), with why. */
	unavailable?: readonly (PickerModel & { reason: string })[];
	/** Every allowed model, so a kept but superseded choice still has a name. */
	models: readonly PickerModel[];
	/** The models a new selection may pick. */
	choices: readonly PickerModel[];
	selectedRef: string | null;
	onSelect: (ref: string) => void;
}) {
	const label =
		models.find((model) => model.ref === selectedRef)?.label ?? "Auto";
	if (choices.length === 0 && unavailable.length === 0) {
		return (
			<Button
				type="button"
				size="sm"
				variant="ghost"
				className="chat-composer-picker"
				disabled
				aria-label={`Model: ${label}`}
				title="Your organization picks the model"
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
					{choices.map((model) => (
						<DropdownMenuRadioItem
							closeOnClick
							key={model.ref}
							value={model.ref}
						>
							{model.label}
							<DropdownMenuRadioItemIndicator />
						</DropdownMenuRadioItem>
					))}
					{unavailable.map((model) => (
						<DropdownMenuRadioItem
							key={model.ref}
							value={model.ref}
							disabled
							title={model.reason}
						>
							<span className="flex flex-col">
								<span>{model.label} (unavailable)</span>
								<span className="text-xs text-kumo-subtle">{model.reason}</span>
							</span>
						</DropdownMenuRadioItem>
					))}
				</DropdownMenuRadioGroup>
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
