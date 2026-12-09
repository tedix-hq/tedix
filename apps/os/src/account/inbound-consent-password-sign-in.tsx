import { Descope } from "@descope/react-sdk/flows";
import { useCallback, useRef, useState } from "react";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import {
	isTedixByosLoginScreen,
	TedixByosLoginScreen,
} from "@/account/descope-byos-login-screen";
import {
	DESCOPE_LOGIN_INTERACTIONS,
	resolveDescopePasswordScreen,
	type DescopeByosContext,
	type DescopeFlowNext,
} from "@/shared/descope-byos-contract";
import {
	TedixByosPasswordScreen,
	type ByosPasswordScreenContract,
} from "@/shared/descope-byos-password-screen";

const PASSWORD_FLOW_ID = "sign-up-or-in";

export const CONSENT_PASSWORD_UNAVAILABLE =
	"This email address can't sign in with a password. Use an email code instead.";
const CONSENT_PASSWORD_FAILED =
	"Password sign-in could not finish. Use an email code instead.";

type PasswordSignInScreen =
	| { kind: "login"; context: DescopeByosContext; next: DescopeFlowNext }
	| {
			kind: "password";
			contract: ByosPasswordScreenContract;
			context: DescopeByosContext;
			next: DescopeFlowNext;
	  };

/**
 * Password sign-in before consent, for accounts that sign in with a password,
 * such as a marketplace reviewer's. Descope accepts a password only inside a
 * flow (its password API is disabled for the project), and only the
 * sign-up-or-in flow's reviewer screen takes one, behind Descope's own identity
 * and membership check. That flow ends with a Descope session, so the consent
 * flow that starts afterwards is already signed in. Any other route the flow
 * takes for the entered address, such as an emailed link, returns to the email
 * code, because this page cannot follow it.
 */
export function InboundConsentPasswordSignIn({
	onSignedIn,
	onUseEmailCode,
}: {
	onSignedIn: () => void;
	onUseEmailCode: (error?: string) => void;
}) {
	const [screen, setScreen] = useState<PasswordSignInScreen | null>(null);
	const passwordSubmitted = useRef(false);
	const useEmailCode = useRef(onUseEmailCode);
	useEmailCode.current = onUseEmailCode;
	const onScreenUpdate = useCallback(
		(
			screenName: string,
			context: Record<string, unknown>,
			next: DescopeFlowNext,
		) => {
			const contract = resolveDescopePasswordScreen(
				PASSWORD_FLOW_ID,
				screenName,
			);
			if (contract?.mode === "sign-in") {
				setScreen({
					kind: "password",
					contract: { ...contract, backLabel: "Use an email code instead" },
					context: context as DescopeByosContext,
					next: async (interaction, form) => {
						if (interaction === contract.back) {
							useEmailCode.current();
							return;
						}
						passwordSubmitted.current = true;
						return next(interaction, form);
					},
				});
				return true;
			}
			if (isTedixByosLoginScreen(screenName)) {
				passwordSubmitted.current = false;
				setScreen({
					kind: "login",
					context: context as DescopeByosContext,
					next,
				});
				return true;
			}
			if (!passwordSubmitted.current) {
				useEmailCode.current(CONSENT_PASSWORD_UNAVAILABLE);
				return true;
			}
			// After the password, Descope shows its own remaining steps.
			setScreen(null);
			return false;
		},
		[],
	);
	return (
		<IdentityJourneyFrame
			title="Authorize access"
			description="Sign in with your password to review the access requested by this application."
		>
			<div hidden={Boolean(screen)}>
				<Descope
					flowId={PASSWORD_FLOW_ID}
					onScreenUpdate={onScreenUpdate}
					onSuccess={() => onSignedIn()}
					onError={() => useEmailCode.current(CONSENT_PASSWORD_FAILED)}
				/>
			</div>
			{screen?.kind === "login" ? (
				<TedixByosLoginScreen
					context={screen.context}
					interactions={{
						email: DESCOPE_LOGIN_INTERACTIONS[PASSWORD_FLOW_ID].email,
					}}
					next={screen.next}
				/>
			) : null}
			{screen?.kind === "password" ? (
				<TedixByosPasswordScreen
					contract={screen.contract}
					context={screen.context}
					next={screen.next}
				/>
			) : null}
		</IdentityJourneyFrame>
	);
}
