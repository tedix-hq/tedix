import {
	type BrokerPrefix,
	buildBrokerStartPath,
	buildOsAuthReturnUrl,
} from "@/shared/session-status";
import { Button } from "@/components/kumo/button";
import { TedixBrandMark } from "@/shared/tedix-brand";
import {
	AccountAuthProvider,
	CredentialPostLoginScreen,
} from "./account-login-primitives";

export function BrokerLoginPage({
	brokerPrefix,
	redirectTo,
	title = "Sign in to Tedix OS",
	description = "Continue to your organization.",
}: {
	brokerPrefix: BrokerPrefix;
	redirectTo?: string;
	title?: string;
	description?: string;
}) {
	return (
		// This login-only SDK emits one fresh token pair to the broker. It neither
		// persists nor rotates credentials; the broker is the sole session owner.
		<AccountAuthProvider>
			<CredentialPostLoginScreen
				title={title}
				description={description}
				redirectUrl={buildOsAuthReturnUrl(window.location.href)}
				buildAction={() => {
					const destination = new URL(
						redirectTo ?? buildOsAuthReturnUrl(window.location.href),
						window.location.origin,
					);
					return buildBrokerStartPath(brokerPrefix, {
						redirectTo: `${destination.pathname}${destination.search}`,
					});
				}}
			/>
		</AccountAuthProvider>
	);
}

/**
 * A sign-in link was opened in a browser that did not ask for it, such as a
 * phone when the sign-in started on a computer. It names no account.
 */
export function SignInStartedElsewhere() {
	return (
		<main className="centered-state">
			<TedixBrandMark />
			<p role="status">
				This link only works in the browser where you started. Open it there, or
				sign in here instead.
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
