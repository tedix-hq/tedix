import { LoadingArea } from "@/components/loading-area";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { CodeInline } from "@/components/kumo/code";
import { Text } from "@/components/kumo/text";
import { ConsentRequestSummary } from "@/account/consent-request-summary";
import { errorMessage } from "@/lib/orpc-error";

/**
 * Opened without the CLI's callback params (e.g. someone browsed here): the
 * page cannot complete a login on its own, so guide them back to the CLI.
 */
export function CliLoginMissingRequest() {
	return (
		<ConsentRequestSummary
			title="Start a new sign-in"
			description="This link is incomplete. Start again from Tedix Desktop or your terminal."
		>
			<Text role="control" tone="secondary">
				For Tedix CLI, run <CodeInline>tedix login</CodeInline>.
			</Text>
		</ConsentRequestSummary>
	);
}

export function CliLoginPreparing() {
	return (
		<ConsentRequestSummary
			title="Preparing your organization"
			description="Checking your account and the organizations you belong to."
			loading
		>
			<LoadingArea className="h-24" label="Preparing your organization" />
		</ConsentRequestSummary>
	);
}

export function CliLoginOnboardingFailed({
	error,
	onRetry,
}: {
	error: unknown;
	onRetry: () => void;
}) {
	return (
		<ConsentRequestSummary title="Could not prepare your organization">
			<Alert
				variant="destructive"
				action={
					<Button type="button" size="sm" variant="outline" onClick={onRetry}>
						Try again
					</Button>
				}
			>
				<AlertTitle>Organization setup failed</AlertTitle>
				<AlertDescription>
					{errorMessage(
						error,
						"Tedix could not finish setting up your organization.",
					)}
				</AlertDescription>
			</Alert>
		</ConsentRequestSummary>
	);
}
