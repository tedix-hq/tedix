import { Check, DotsThree } from "@phosphor-icons/react";
import { type RunnerProvider } from "@tedix/api-contract/schemas/runner-policy";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuGroup,
	DropdownMenuItem,
	DropdownMenuSeparator,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { WithTooltip } from "@/components/kumo/tooltip";

export type ProviderActions = {
	onDetails: () => void;
	onTest?: () => void;
	onReplace?: () => void;
	onLimit?: () => void;
	onCodingWork?: () => void;
	onMove?: (direction: -1 | 1) => void;
	canMoveUp: boolean;
	canMoveDown: boolean;
	onRemove?: () => void;
};

export function ProviderMenu({
	provider,
	canEdit,
	busy,
	testing,
	actions,
}: {
	provider: RunnerProvider;
	canEdit: boolean;
	busy: boolean;
	testing: boolean;
	actions: ProviderActions;
}) {
	const edits = canEdit
		? [
				actions.onTest && (
					<DropdownMenuItem
						key="test"
						disabled={busy || testing}
						onClick={actions.onTest}
					>
						{testing ? "Testing…" : "Test connection"}
					</DropdownMenuItem>
				),
				actions.onReplace && (
					<DropdownMenuItem
						key="replace"
						disabled={busy}
						onClick={actions.onReplace}
					>
						Replace key
					</DropdownMenuItem>
				),
				actions.onLimit && (
					<DropdownMenuItem
						key="limit"
						disabled={busy}
						onClick={actions.onLimit}
					>
						Set spend limit…
					</DropdownMenuItem>
				),
				actions.onCodingWork && (
					<DropdownMenuItem
						key="coding"
						disabled={busy}
						onClick={actions.onCodingWork}
					>
						<Check
							aria-hidden
							size={14}
							className={provider.useForCodingWork ? "" : "invisible"}
						/>
						Use for coding Work
					</DropdownMenuItem>
				),
			].filter(Boolean)
		: [];
	const move =
		canEdit && actions.onMove
			? [
					<DropdownMenuItem
						key="up"
						disabled={busy || !actions.canMoveUp}
						onClick={() => actions.onMove?.(-1)}
					>
						Move up
					</DropdownMenuItem>,
					<DropdownMenuItem
						key="down"
						disabled={busy || !actions.canMoveDown}
						onClick={() => actions.onMove?.(1)}
					>
						Move down
					</DropdownMenuItem>,
				]
			: [];
	return (
		<DropdownMenu>
			<WithTooltip label="More actions">
				<DropdownMenuTrigger
					render={
						<Button
							variant="ghost"
							size="icon-sm"
							aria-label={`Actions for ${provider.name}`}
						/>
					}
				>
					<DotsThree aria-hidden weight="bold" className="size-5" />
				</DropdownMenuTrigger>
			</WithTooltip>
			<DropdownMenuContent align="end" className="min-w-48">
				<DropdownMenuGroup>
					<DropdownMenuItem onClick={actions.onDetails}>
						Details
					</DropdownMenuItem>
					{edits}
				</DropdownMenuGroup>
				{move.length > 0 && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuGroup>{move}</DropdownMenuGroup>
					</>
				)}
				{canEdit && actions.onRemove && (
					<>
						<DropdownMenuSeparator />
						<DropdownMenuItem
							variant="destructive"
							disabled={busy}
							onClick={actions.onRemove}
						>
							Remove…
						</DropdownMenuItem>
					</>
				)}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
