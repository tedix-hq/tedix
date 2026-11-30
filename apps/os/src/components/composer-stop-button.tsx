import { useEffect, useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";

/** A Stop that never lands re-enables after this long, so it can be retried. */
const STOP_PENDING_MAX_MS = 8_000;

/**
 * Stop for a running turn, drawn in the Send slot while nothing is typed: a
 * round red button with a white square. After a click it stays disabled and
 * says "Stopping…" until the run ends (the button unmounts or `runId`
 * changes) or the timeout lets the person try again.
 */
export function ComposerStopButton({
	runId,
	onStop,
	disabled = false,
	tooltip = "Stop",
}: {
	runId: string;
	onStop: () => void;
	disabled?: boolean;
	tooltip?: string;
}) {
	const [pendingRunId, setPendingRunId] = useState<string | null>(null);
	const pending = pendingRunId === runId;
	useEffect(() => {
		if (!pending) return;
		const timeout = setTimeout(
			() => setPendingRunId(null),
			STOP_PENDING_MAX_MS,
		);
		return () => clearTimeout(timeout);
	}, [pending]);
	return (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						aria-label={pending ? "Stopping" : "Stop"}
						className="!rounded-full"
						disabled={disabled || pending}
						onClick={() => {
							if (pending) return;
							setPendingRunId(runId);
							onStop();
						}}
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
			<TooltipContent>{pending ? "Stopping…" : tooltip}</TooltipContent>
		</Tooltip>
	);
}
