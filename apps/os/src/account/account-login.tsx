import {
	type BrokerPrefix,
	buildBrokerStartPath,
	buildOsAuthReturnUrl,
} from "@/shared/session-status";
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
