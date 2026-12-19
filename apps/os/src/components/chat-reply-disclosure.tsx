import { Button } from "@/components/kumo/button";

export function ChatReplyDisclosure({
	folded,
	onToggle,
}: {
	folded: boolean;
	onToggle: () => void;
}) {
	return (
		<Button
			aria-expanded={!folded}
			onClick={onToggle}
			size="xs"
			variant="ghost"
		>
			{folded ? "Expand reply" : "Fold reply"}
		</Button>
	);
}
