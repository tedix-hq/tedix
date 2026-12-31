import { Button } from "@/components/kumo/button";
import type { MouseEvent } from "react";
import { germanCopy } from "@/shared/os-copy-de";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";

/**
 * Stop for a running turn, drawn in the Send slot while nothing is typed: a
 * round red button with a white square.
 */
export function ComposerStopButton({
	pending,
	onStop,
	disabled = false,
	tooltip = germanCopy("Stop", "Anhalten"),
}: {
	pending: boolean;
	onStop: (event: MouseEvent) => void;
	disabled?: boolean;
	tooltip?: string;
}) {
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						aria-label={
							pending
								? germanCopy("Stopping", "Wird angehalten")
								: germanCopy("Stop", "Anhalten")
						}
						className="!rounded-full"
						disabled={disabled || pending}
						onClick={onStop}
						size="icon-sm"
						type="button"
						variant="destructive"
					/>
				}
			>
				<svg
					aria-hidden
					fill="currentColor"
					height="12"
					viewBox="0 0 12 12"
					width="12"
				>
					<rect height="8" rx="1.5" width="8" x="2" y="2" />
				</svg>
			</TooltipTrigger>
			<TooltipContent>
				{pending ? germanCopy("Stopping…", "Wird angehalten …") : tooltip}
			</TooltipContent>
		</Tooltip>
	);
}
