import { ArrowBendUpRight } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export function ContinueInNewChatButton({ onClick }: { onClick: () => void }) {
	return (
		<Button
			onClick={onClick}
			size="icon-sm"
			title="Continue in new chat"
			variant="ghost"
			icon={<ArrowBendUpRight aria-hidden />}
		/>
	);
}
