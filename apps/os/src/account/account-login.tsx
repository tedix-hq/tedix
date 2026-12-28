import {
	type BrokerPrefix,
	buildBrokerStartPath,
	buildOsAuthReturnUrl,
} from "@/shared/session-status";
import { Button } from "@/components/kumo/button";
import { TedixBrandMark } from "@/shared/tedix-brand";
import { IdentityJourneyFrame } from "./identity-journey";

/**
 * Opens the central sign-in form. The form itself never mounts here: the
 * sign-in service accepts a result only for a form it opened.
 */
export function BrokerLoginPage({
	brokerPrefix,
	title = "Sign in to Tedix OS",
	description = "Continue to your organization.",
}: {
	brokerPrefix: BrokerPrefix;
	title?: string;
	description?: string;
}) {
	return (
		<IdentityJourneyFrame title={title} description={description}>
			<Button
				className="justify-center"
				onClick={() => {
					const destination = new URL(
						buildOsAuthReturnUrl(window.location.href),
					);
					window.location.assign(
						buildBrokerStartPath(brokerPrefix, {
							redirectTo: `${destination.pathname}${destination.search}`,
						}),
					);
				}}
			>
				Sign in
			</Button>
		</IdentityJourneyFrame>
	);
}

/**
 * A sign-in link was opened in a browser that did not ask for it, such as a
 * phone when the sign-in started on a computer. The link is used up and
 * nobody was signed in. This browser can ask for its own email. The page
 * names no account.
 */
export function SignInStartedElsewhere() {
	return (
		<main className="centered-state">
			<TedixBrandMark />
			<p role="status">
				Sign-in did not finish. This link was opened in a different browser from
				the one that asked for it, and a link works only once. To sign in here,
				ask for a new email and open it in this browser.
			</p>
			<Button
				className="max-w-full justify-center"
				onClick={() =>
					window.location.replace(buildOsAuthReturnUrl(window.location.href))
				}
			>
				Sign in here
			</Button>
		</main>
	);
}
