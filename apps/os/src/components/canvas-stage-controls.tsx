import { X } from "@phosphor-icons/react";
import type { ReactNode, Ref } from "react";
import { Button } from "@/components/kumo/button";
import { WithTooltip } from "@/components/kumo/tooltip";

export function CanvasStageControls({
	actionsRef,
	children,
	onClose,
}: {
	actionsRef: Ref<HTMLDivElement>;
	children: ReactNode;
	onClose: () => void;
}) {
	return (
		<div className="canvas-workpiece-controls">
			<div className="canvas-workpiece-actions" ref={actionsRef} />
			{children}
			<WithTooltip label="Close (Esc)">
				<Button
					aria-label="Close"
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
