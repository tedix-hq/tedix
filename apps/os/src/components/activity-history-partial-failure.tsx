import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";

export function PartialFailure({
	message,
	onRetry,
	retrying,
}: {
	message: string;
	onRetry: () => void;
	retrying: boolean;
}) {
	return (
		<div className="flex min-w-0 flex-wrap items-center gap-2 px-4 pb-3">
			<Text className="m-0 min-w-0" role="label" tone="secondary">
				{message}
			</Text>
			<Button
				aria-busy={retrying}
				disabled={retrying}
				onClick={onRetry}
				size="sm"
				variant="secondary"
			>
				{retrying ? "Trying again…" : "Try again"}
			</Button>
		</div>
	);
}
