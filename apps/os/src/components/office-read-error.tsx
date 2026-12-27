import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { errorMessage } from "@/lib/orpc-error";

export function OfficeReadError({
	resource,
	error,
	onRetry,
	retrying,
}: {
	resource: string;
	error: unknown;
	onRetry: () => unknown;
	retrying: boolean;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			<div role="alert">
				<Text as="p" role="label" tone="error">
					Couldn't load {resource} —{" "}
					{errorMessage(
						error,
						"The service is unavailable. Try again shortly.",
					)}
				</Text>
			</div>
			<Button
				type="button"
				variant="outline"
				size="sm"
				onClick={() => void onRetry()}
				disabled={retrying}
				aria-busy={retrying}
			>
				{retrying ? "Trying again…" : "Try again"}
			</Button>
		</div>
	);
}
