import { Selection, X } from "@phosphor-icons/react";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";

export function WorkspaceChatFocusChip({
	focus,
	onRemove,
}: {
	focus?: WorkspaceChatFocus | null;
	onRemove?: () => void;
}) {
	if (!focus) return null;
	return (
		<div className="flex min-w-0 items-center gap-1">
			<Badge
				variant="outline"
				className="min-w-0"
				title={focus.label}
				icon={<Selection aria-hidden />}
			>
				<span className="sr-only">Shown to the agent: </span>
				<span className="truncate">{focus.label}</span>
			</Badge>
			{onRemove ? (
				<Button
					type="button"
					size="icon-sm"
					variant="ghost"
					icon={<X aria-hidden />}
					aria-label="Remove app selection"
					onClick={onRemove}
				/>
			) : null}
		</div>
	);
}
