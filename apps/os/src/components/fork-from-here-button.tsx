import { GitFork } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";

export function ForkFromHereButton({ onClick }: { onClick: () => void }) {
	return (
		<Button
			aria-label="Fork from here"
			icon={<GitFork aria-hidden />}
			onClick={onClick}
			size="icon-sm"
			title="Fork from here"
			variant="ghost"
		/>
	);
}
