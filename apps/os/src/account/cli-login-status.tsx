import { LoadingArea } from "@/components/loading-area";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { CodeInline } from "@/components/kumo/code";
import { Text } from "@/components/kumo/text";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import { errorMessage } from "@/lib/orpc-error";

/**
 * Opened without the CLI's callback params (e.g. someone browsed here): the
 * page cannot complete a login on its own, so guide them back to the CLI.
 */
export function CliLoginMissingRequest() {
	return (
		<IdentityJourneyFrame
			kind="cli"
			eyebrow="TEDIX CLI"
			title="Finish this from your terminal"
			description="This page completes a Tedix CLI login and needs a state-bound request from your terminal."
		>
			<Text role="control" tone="secondary" className="mt-4">
				Run <CodeInline>tedix login</CodeInline> in your terminal. It will
				reopen this page with everything needed to continue safely.
			</Text>
		</IdentityJourneyFrame>
	);
}

export function CliLoginPreparing() {
	return (
		<IdentityJourneyFrame
			kind="cli"
			eyebrow="TEDIX CLI"
			title="Preparing your organization"
			description="Tedix Identity is checking your account and organization memberships."
			loading
		>
			<LoadingArea className="h-24" label="Preparing your organization" />
		</IdentityJourneyFrame>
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
		<IdentityJourneyFrame
			kind="cli"
			eyebrow="TEDIX CLI"
			title="Could not prepare your organization"
			description="Tedix Identity could not finish the account setup required by this CLI request."
		>
			<Alert
				variant="destructive"
				action={
					<Button type="button" size="sm" variant="outline" onClick={onRetry}>
						Retry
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
		</IdentityJourneyFrame>
	);
}
