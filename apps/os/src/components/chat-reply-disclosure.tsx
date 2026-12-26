import { CaretDown, CaretUp } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export function ChatReplyDisclosure({
	folded,
	onToggle,
}: {
	folded: boolean;
	onToggle: () => void;
}) {
	return folded ? (
		<Button
			aria-expanded={false}
			onClick={onToggle}
			size="sm"
			variant="ghost"
			icon={<CaretDown aria-hidden />}
		>
			Expand reply
		</Button>
	) : (
		<Button
			aria-expanded
			onClick={onToggle}
			size="icon-sm"
			variant="ghost"
			title="Fold reply"
			icon={<CaretUp aria-hidden />}
		/>
	);
}
