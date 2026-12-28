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
 * phone when the sign-in started on a computer. The link is used up for the
 * browser that asked. This one may continue: the sign-in service signs it in
 * if the link left a session here, and otherwise shows the sign-in form. It
 * names no account.
 */
export function SignInStartedElsewhere() {
	return (
		<main className="centered-state">
			<TedixBrandMark />
			<p role="status">
				Sign-in did not finish in the browser that asked for it: this link was
				opened in a different one, and a link works only once. You can continue
				here instead.
			</p>
			<Button
				className="max-w-full justify-center"
				onClick={() =>
					window.location.replace(buildOsAuthReturnUrl(window.location.href))
				}
			>
				Continue here
			</Button>
		</main>
	);
}
