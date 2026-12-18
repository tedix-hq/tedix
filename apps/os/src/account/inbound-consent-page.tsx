import { Loader } from "@/components/kumo/loader";
import { Descope, useDescope } from "@descope/react-sdk/flows";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { TedixDescopeProvider } from "@/shared/descope-provider";
import { Button } from "@/components/kumo/button";
import { useDocumentTitle } from "@/lib/use-document-title";
import { TedixBrandLogo } from "@/shared/tedix-brand";
import { IdentityJourneyFrame } from "@/account/identity-journey";
import { InboundConsentPasswordSignIn } from "@/account/inbound-consent-password-sign-in";
import {
	isTedixByosLoginScreen,
	TedixByosLoginScreen,
} from "@/account/descope-byos-login-screen";
import {
	DESCOPE_LOGIN_INTERACTIONS,
	DESCOPE_OTP_SCREEN_NAME,
	resolveDescopePasswordScreen,
	type DescopeByosContext,
	type DescopeFlowNext,
} from "@/shared/descope-byos-contract";
import { TedixByosOtpScreen } from "@/shared/descope-byos-otp-screen";
import {
	TedixByosPasswordScreen,
	type ByosPasswordScreenContract,
} from "@/shared/descope-byos-password-screen";
import {
	GroupedConsentScreen,
	type ConsentScreenState,
} from "./grouped-consent-screen";
import {
	inboundConsentContextError,
	inboundConsentFlowFailure,
	type InboundConsentFlowFailure,
} from "./inbound-consent-errors";
import {
	inboundConsentClientReference,
	inboundConsentRequestedPermissions,
} from "./inbound-consent-scopes";
import {
	inboundConsentCallbackUrl,
	inboundConsentRecoveryUrl,
	inboundConsentResourceUrl,
	inboundConsentTenant,
} from "./inbound-consent-urls";

const INBOUND_CONSENT_FLOW_ID = "inbound-apps-multi-org-consent";
const INBOUND_CONSENT_SCREEN_NAMES = new Set([
	"Consent Screen - Verified App",
	"Consent Screen - Unverified App",
	"Consent Screen - Verified",
	"Consent Screen - Unverified",
]);

type LoginScreenState = {
	kind: "login";
	context: DescopeByosContext;
	next: DescopeFlowNext;
};

type OtpScreenState = {
	kind: "otp";
	context: DescopeByosContext;
	next: DescopeFlowNext;
};

type InboundCustomScreenState =
	| ConsentScreenState
	| LoginScreenState
	| OtpScreenState
	| {
			kind: "password";
			contract: ByosPasswordScreenContract;
			context: DescopeByosContext;
			next: DescopeFlowNext;
	  };

function InboundConsentFlow() {
	const descope = useDescope();
	const recoveryUrl = useRef(
		inboundConsentRecoveryUrl(
			window.location.href,
			document.referrer,
			window.sessionStorage,
		),
	);
	const callbackUrl = useRef(
		inboundConsentCallbackUrl(window.location.href, recoveryUrl.current),
	);
	const clientReference = useRef(
		inboundConsentClientReference(recoveryUrl.current, window.location.href),
	);
	const tenant = useMemo(() => inboundConsentTenant(window.location.href), []);
	const flowId = INBOUND_CONSENT_FLOW_ID;
	const [customScreen, setCustomScreen] =
		useState<InboundCustomScreenState | null>(null);
	const [flowError, setFlowError] = useState<InboundConsentFlowFailure | null>(
		null,
	);
	const [recovering, setRecovering] = useState(false);
	const onScreenUpdate = useCallback(
		(
			screenName: string,
			context: Record<string, unknown>,
			next: DescopeFlowNext,
		) => {
			const contract = resolveDescopePasswordScreen(flowId, screenName);
			if (contract) {
				// Wrong-password context errors are retryable on this exact screen;
				// they are not a failed OAuth finish or invalid refresh family.
				setCustomScreen({ kind: "password", contract, context, next });
				return true;
			}
			const contextError = inboundConsentContextError(context);
			if (contextError) {
				setCustomScreen(null);
				setFlowError(inboundConsentFlowFailure(contextError));
				return true;
			}
			if (isTedixByosLoginScreen(screenName)) {
				setCustomScreen({
					kind: "login",
					context: context as DescopeByosContext,
					next,
				});
				return true;
			}
			if (screenName === DESCOPE_OTP_SCREEN_NAME) {
				setCustomScreen({
					kind: "otp",
					context: context as DescopeByosContext,
					next,
				});
				return true;
			}
			if (!INBOUND_CONSENT_SCREEN_NAMES.has(screenName)) {
				setCustomScreen(null);
				return false;
			}
			const scopes = inboundConsentRequestedPermissions(context);
			if (!scopes) {
				setCustomScreen(null);
				setFlowError("lost-request");
				return true;
			}
			setCustomScreen({ kind: "consent", context, next, scopes });
			return true;
		},
		[flowId],
	);
	const recoverSession = async () => {
		if (recovering) return;
		setRecovering(true);
		if (flowError === "invalid-session") {
			try {
				// Clear only a known-invalid refresh family before replaying the original
				// immutable authorization transaction. An OAuth-code failure does not
				// invalidate an otherwise healthy central browser session.
				await descope.logout();
			} catch {
				// Logout is best-effort when the family is already invalid.
			}
		}
		window.location.replace(recoveryUrl.current ?? "/account/organizations");
	};

	if (flowError) {
		return (
			<IdentityJourneyFrame
				title={
					flowError === "invalid-session"
						? "Sign in again to authorize"
						: flowError === "expired-callback"
							? "Authorization request expired"
							: flowError === "lost-request"
								? "Restart this authorization"
								: "Authorization could not continue"
				}
				description={
					flowError === "lost-request"
						? recoveryUrl.current
							? "This page was reloaded or reopened, so the requested permissions are no longer available. Nothing was approved. Retry to load the original request again."
							: "This page was reloaded or reopened, so the requested permissions are no longer available. Nothing was approved. Start the connection again from the application that requested access."
						: flowError === "invalid-session"
							? "Your sign-in session is no longer valid. Authorization could not finish; consent may already have been recorded. Sign in again to resume this request."
							: flowError === "expired-callback"
								? recoveryUrl.current
									? "This one-time sign-in callback was already used or expired. Return to the application that requested access to check the result before retrying the preserved authorization request."
									: "This one-time sign-in callback was already used or expired. Return to the application that requested access to check the result. If login did not complete, start a new login."
								: "Authorization could not finish. Consent may already have been recorded. Return to the application that requested access to check the result before retrying."
				}
			>
				<Button disabled={recovering} onClick={() => void recoverSession()}>
					{recovering
						? "Preparing authorization…"
						: recoveryUrl.current
							? flowError === "invalid-session"
								? "Sign in and retry"
								: "Retry authorization"
							: "Return to Tedix OS"}
				</Button>
			</IdentityJourneyFrame>
		);
	}

	return (
		<>
			<div hidden={Boolean(customScreen)}>
				<IdentityJourneyFrame
					title="Authorize access"
					description="Sign in to review the access requested by this application."
				>
					<Descope
						flowId={flowId}
						tenant={tenant}
						redirectUrl={callbackUrl.current}
						onScreenUpdate={onScreenUpdate}
						onError={(event) =>
							setFlowError(inboundConsentFlowFailure(event.detail))
						}
					/>
				</IdentityJourneyFrame>
			</div>
			{customScreen?.kind === "login" ? (
				<IdentityJourneyFrame
					title="Authorize access"
					description="Sign in to review the access requested by this application."
				>
					<TedixByosLoginScreen
						context={customScreen.context}
						interactions={DESCOPE_LOGIN_INTERACTIONS[flowId]}
						next={customScreen.next}
					/>
				</IdentityJourneyFrame>
			) : null}
			{customScreen?.kind === "password" ? (
				<IdentityJourneyFrame
					title="Authorize access"
					description="Sign in to review the access requested by this application."
				>
					<TedixByosPasswordScreen
						key={customScreen.contract.mode}
						{...customScreen}
					/>
				</IdentityJourneyFrame>
			) : null}
			{customScreen?.kind === "otp" ? (
				<IdentityJourneyFrame
					title="Check your email"
					description="Verify your email to continue reviewing this access request."
				>
					<TedixByosOtpScreen
						context={customScreen.context}
						next={customScreen.next}
					/>
				</IdentityJourneyFrame>
			) : null}
			{customScreen?.kind === "consent" ? (
				<GroupedConsentScreen
					key={JSON.stringify(customScreen.scopes)}
					state={customScreen}
					tenant={tenant}
					clientId={clientReference.current}
					resourceUrl={inboundConsentResourceUrl(callbackUrl.current)}
					onFlowError={(error) =>
						setFlowError(inboundConsentFlowFailure(error))
					}
				/>
			) : null}
		</>
	);
}

/** OTP screen ids for the pre-flow email sign-in, which drives the Descope API. */
const CONSENT_SIGN_IN_OTP_INTERACTIONS = {
	verify: "verify",
	resend: "resend",
	back: "back",
} as const;

const CONSENT_SIGN_IN_UNKNOWN_EMAIL =
	"No Tedix account uses this email address. Check the address, or ask your organization's admin to invite you.";

/**
 * Email-code sign-in for a browser with no Descope session. A sign-in inside
 * the consent flow leaves no session until that flow finishes, so the consent
 * screen could not load its choices. This sign-in ends with Descope's own
 * session cookie on the auth host; the consent flow that starts afterwards
 * finds that session, skips its sign-in, and its API calls carry it. It only
 * signs in existing users: connecting an agent needs an organization anyway.
 * An account with a password, such as a marketplace reviewer's, can choose
 * the password sign-in instead.
 */
function InboundConsentSignIn({ onSignedIn }: { onSignedIn: () => void }) {
	const descope = useDescope();
	const [email, setEmail] = useState<string | null>(null);
	const [password, setPassword] = useState(false);
	const [context, setContext] = useState<DescopeByosContext | undefined>();
	const sendCode = async (address: string) => {
		setContext(undefined);
		const result = await descope.otp.signIn.email(address);
		if (result.ok) return true;
		if (result.error?.errorCode !== "E062108") throw new Error("Code not sent");
		setContext({ error: CONSENT_SIGN_IN_UNKNOWN_EMAIL });
		return false;
	};
	if (password) {
		return (
			<InboundConsentPasswordSignIn
				onSignedIn={onSignedIn}
				onUseEmailCode={(error) => {
					setContext(error ? { error } : undefined);
					setPassword(false);
				}}
			/>
		);
	}
	if (!email) {
		return (
			<IdentityJourneyFrame
				title="Authorize access"
				description="Sign in to review the access requested by this application."
			>
				<TedixByosLoginScreen
					context={context}
					interactions={{ email: "email" }}
					next={async (_interaction, form) => {
						const address = String(form.email ?? "").trim();
						if (await sendCode(address)) setEmail(address);
					}}
				/>
				<Button
					type="button"
					variant="ghost"
					onClick={() => {
						setContext(undefined);
						setPassword(true);
					}}
				>
					Sign in with a password
				</Button>
			</IdentityJourneyFrame>
		);
	}
	return (
		<IdentityJourneyFrame
			title="Check your email"
			description="Verify your email to continue reviewing this access request."
		>
			<TedixByosOtpScreen
				context={context}
				interactions={CONSENT_SIGN_IN_OTP_INTERACTIONS}
				next={async (interaction, form) => {
					if (interaction === CONSENT_SIGN_IN_OTP_INTERACTIONS.back) {
						setContext(undefined);
						setEmail(null);
						return;
					}
					if (interaction === CONSENT_SIGN_IN_OTP_INTERACTIONS.resend) {
						await sendCode(email);
						return;
					}
					const result = await descope.otp.verify.email(
						email,
						String(form.code ?? ""),
					);
					if (!result.ok || !result.data?.sessionJwt) {
						throw new Error("Code not verified");
					}
					onSignedIn();
				}}
			/>
		</IdentityJourneyFrame>
	);
}

/**
 * Whether this page load continues a consent flow that is already running: a
 * return from an external sign-in provider, or an error Descope sends back.
 * Those must reach the flow; only a fresh authorization signs in first.
 */
function inboundConsentResumesFlow(locationUrl: string): boolean {
	try {
		const search = new URL(locationUrl).searchParams;
		return search.has("descope-login-flow") || search.has("error");
	} catch {
		return false;
	}
}

function SessionReadyInboundConsent() {
	const descope = useDescope();
	const [state, setState] = useState<"loading" | "sign-in" | "ready">(
		"loading",
	);
	useEffect(() => {
		let active = true;
		// One forced refresh hydrates the consent session from the auth-host
		// HttpOnly refresh cookie (the SDK persists nothing client-side, so
		// there is no app-host copy to guard against) and advances the central
		// broker lineage before the inbound-app flow takes over. Without a
		// session the person signs in here first; consent needs no Tedix OS
		// session because its API calls carry this Descope session.
		void descope
			.refresh(undefined, false)
			.then(
				(result) => Boolean(result.ok && result.data?.sessionJwt),
				() => false,
			)
			.then((signedIn) => {
				if (!active) return;
				setState(
					signedIn || inboundConsentResumesFlow(window.location.href)
						? "ready"
						: "sign-in",
				);
			});
		return () => {
			active = false;
		};
	}, [descope]);
	if (state === "loading") {
		return (
			<main className="centered-state" aria-busy="true">
				<TedixBrandLogo />
				<Loader size="base" />
				<p>Getting the access request ready…</p>
			</main>
		);
	}
	if (state === "sign-in") {
		return <InboundConsentSignIn onSignedIn={() => setState("ready")} />;
	}
	return <InboundConsentFlow />;
}

export function InboundConsentPage() {
	useDocumentTitle("Authorize access");
	// The serialized bootstrap owns the one Descope refresh needed to hydrate
	// consent, then the inbound-app flow owns the transaction through finish.
	return (
		<TedixDescopeProvider>
			<SessionReadyInboundConsent />
		</TedixDescopeProvider>
	);
}
