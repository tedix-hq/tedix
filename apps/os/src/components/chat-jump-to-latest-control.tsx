import { ArrowDown } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

/**
 * Keep the detached-scroll affordance in its own row between the scrollport
 * and composer so it cannot cover cards while the user reads the thread.
 */
export function JumpToLatestControl({
	visible,
	onJump,
}: {
	visible: boolean;
	onJump: () => void;
}) {
	if (!visible) return null;

	return (
		<div
			data-slot="jump-to-latest-control"
			className="pointer-events-none flex shrink-0 justify-center py-1"
		>
			<Button
				aria-label="Jump to latest"
				size="icon-sm"
				variant="outline"
				className="pointer-events-auto !rounded-full bg-kumo-base shadow-tedix-floating"
				icon={<ArrowDown aria-hidden="true" size={16} />}
				onClick={onJump}
			/>
		</div>
	);
}
