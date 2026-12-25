import { ArrowBendUpRight } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export function ContinueInNewChatButton({ onClick }: { onClick: () => void }) {
	return (
		<Button
			onClick={onClick}
			size="xs"
			variant="ghost"
			icon={<ArrowBendUpRight aria-hidden />}
		>
			Continue in new chat
		</Button>
	);
}
