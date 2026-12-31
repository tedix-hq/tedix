import { germanCopy } from "@/shared/os-copy-de";
import { X } from "@phosphor-icons/react";
import type { ReactNode, Ref } from "react";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";

export function CanvasStageControls({
	actionsRef,
	actionsHidden,
	children,
	onClose,
}: {
	actionsRef: Ref<HTMLDivElement>;
	/** The open item's actions, while something else is in front of it. */
	actionsHidden: boolean;
	children: ReactNode;
	onClose: () => void;
}) {
	return (
		<div className="canvas-workpiece-controls">
			<div
				className="canvas-workpiece-actions"
				hidden={actionsHidden}
				ref={actionsRef}
			/>
			{children}
			<WithTooltip label={germanCopy("Close (Esc)", "Schließen (Esc)")}>
				<Button
					aria-label={germanCopy("Close", "Schließen")}
					className="canvas-stage-close"
					icon={<X size={16} />}
					onClick={onClose}
					size="icon-sm"
					variant="ghost"
				/>
			</WithTooltip>
		</div>
	);
}
