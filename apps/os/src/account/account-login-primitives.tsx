import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";
import {
	useCallback,
	useEffect,
	useMemo,
	useState,
	type ReactNode,
} from "react";
import { Button } from "@/components/kumo/button";
import {
	buildOsAuthReturnUrl,
	isDescopeFlowContinuation,
} from "@/shared/session-broker-navigation";
import { TedixDescopeProvider } from "@/shared/descope-provider";
import { descopeStyleProps } from "@/shared/descope-theme";
import { useDocumentTitle } from "@/lib/use-document-title";
import { TedixSignUpOrInFlow } from "./descope-sign-up-or-in-flow";
import {
	IdentityJourneyFrame,
	postSessionTokenForm,
	useIdentityOrganizationContinuation,
} from "./identity-journey";

/** A page slowed 20 times still showed the form within 8 seconds. */
const SIGN_IN_STALLED_AFTER_MS = 15_000;
/** After a failure the form may still arrive, for example from a fallback file. */
const SIGN_IN_RETRY_DELAY_MS = 2_000;
const SIGN_IN_MAX_RETRIES = 2;

// This login-only mount emits one fresh token pair to the broker. The
// canonical broker-safe provider neither persists nor rotates credentials;
// the session broker is the sole session owner.
export function AccountAuthProvider({ children }: { children: ReactNode }) {
	return <TedixDescopeProvider>{children}</TedixDescopeProvider>;
}

export function AccountLoginFrame({
	title,
	description,
	flowReady,
	continuing = false,
	stalled,
	children,
	status,
	error,
}: {
	title: string;
	description: string;
	flowReady: boolean;
	continuing?: boolean;
	/** Shown instead of the loading placeholder when the flow does not start. */
	stalled?: ReactNode;
	children: ReactNode;
	status?: string | null;
	error?: string | null;
}) {
	return (
		<IdentityJourneyFrame
			title={title}
			description={description}
			loading={!flowReady || continuing}
			loadingLabel={continuing ? "Finishing sign-in…" : undefined}
			loadingProblem={stalled}
			status={status}
			error={error}
		>
			{children}
		</IdentityJourneyFrame>
	);
}

/**
 * The sign-in service did not start. It removes an emailed link's one-time
 * code from the address before checking it, so a plain reload would lose the
 * link: `openedUrl` is the address as the person opened it.
 */
function SignInStalled({
	error,
	openedUrl,
}: {
	/** Set when the person was already verified, which uses the link up. */
	error: string | null;
	openedUrl: string;
}) {
	const startOver = () =>
		window.location.replace(buildOsAuthReturnUrl(openedUrl));
	const tryAgain = () =>
		error ? startOver() : window.location.replace(openedUrl);
	return (
		<div className="grid gap-3">
			<p role="alert">{error ?? IDENTITY_JOURNEY_COPY.errors.signInStalled}</p>
			<Button type="button" className="w-full" onClick={tryAgain}>
				Try again
			</Button>
			{!error && isDescopeFlowContinuation(openedUrl) ? (
				<Button
					type="button"
					variant="outline"
					className="w-full"
					onClick={startOver}
				>
					Get a new link
				</Button>
			) : null}
		</div>
	);
}

/**
 * The one credential-handoff login screen. Both broker logins (account and
 * CLI/product) authenticate through the same BYOS flow and then hand the
 * fresh session JWT to their target via a top-level form POST; only the
 * target URL, copy, and organization preparation differ.
 */
export function CredentialPostLoginScreen({
	buildAction,
	description,
	errorMessage = IDENTITY_JOURNEY_COPY.errors.continuation,
	prepareOrganization = true,
	redirectUrl,
	title,
}: {
	/** Resolved at success time so the destination reflects the live URL. */
	buildAction: () => string;
	description: string;
	errorMessage?: string;
	prepareOrganization?: boolean;
	redirectUrl: string;
	title: string;
}) {
	useDocumentTitle("Sign in");
	// Read before the flow mounts and changes the address.
	const [openedUrl] = useState(() => window.location.href);
	const [flowReady, setFlowReady] = useState(false);
	const [verified, setVerified] = useState(false);
	const [stalled, setStalled] = useState(false);
	const [retries, setRetries] = useState(0);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (flowReady || verified) return;
		const timer = window.setTimeout(
			() => setStalled(true),
			SIGN_IN_STALLED_AFTER_MS,
		);
		return () => window.clearTimeout(timer);
	}, [flowReady, verified]);
	// The service reports a missing file or a refused request only in its log,
	// which stays out of the console.
	const logger = useMemo(
		() => ({
			...descopeStyleProps().logger,
			error: () => setFailed(true),
		}),
		[],
	);
	useEffect(() => {
		if (!failed || flowReady || verified || stalled) return;
		const timer = window.setTimeout(() => {
			// An emailed link leaves the address just before its code is sent.
			// Sending the code again could use the link up, so stop there.
			const linkSent =
				isDescopeFlowContinuation(openedUrl) &&
				!isDescopeFlowContinuation(window.location.href);
			if (linkSent || retries >= SIGN_IN_MAX_RETRIES) {
				setStalled(true);
				return;
			}
			// The SDK reuses script elements across flow mounts, including ones
			// whose request failed. Let its normal CDN and integrity checks run again.
			for (const script of document.querySelectorAll(
				'script[id^="npmlib-descope_web-components-ui-"][status="error"]',
			))
				script.remove();
			setFailed(false);
			setRetries(retries + 1);
		}, SIGN_IN_RETRY_DELAY_MS);
		return () => window.clearTimeout(timer);
	}, [failed, flowReady, openedUrl, retries, stalled, verified]);
	const params = new URL(openedUrl).searchParams;
	const deadline = Number(params.get("expires")) * 1000;
	const intent = params.get("intent");
	const [expired, setExpired] = useState(
		() => deadline > 0 && deadline <= Date.now(),
	);
	const [otherTab, setOtherTab] = useState(false);
	useEffect(() => {
		if (!deadline || expired || deadline - Date.now() > 2147483647) return;
		const timer = window.setTimeout(
			() => setExpired(true),
			deadline - Date.now(),
		);
		return () => window.clearTimeout(timer);
	}, [deadline, expired]);
	useEffect(() => {
		if (!intent || typeof BroadcastChannel === "undefined") return;
		// The provider can show success in the requesting tab before Tedix
		// has a session. Only the tab checking the link can show the result.
		const channel = new BroadcastChannel(`tedix-sign-in:${intent}`);
		if (isDescopeFlowContinuation(openedUrl)) channel.postMessage("checking");
		else
			channel.onmessage = (event) => {
				if (event.data === "checking") setOtherTab(true);
			};
		return () => channel.close();
	}, [intent, openedUrl]);
	const continueJourney = useCallback(
		(sessionJwt: string) => {
			postSessionTokenForm(buildAction(), sessionJwt);
		},
		[buildAction],
	);
	const { continueAfterAuthentication, error, preparing } =
		useIdentityOrganizationContinuation({
			continueJourney,
			errorMessage,
			prepareOrganization,
		});
	if (expired || otherTab) {
		// The Mac app checks the link itself; the person has nothing to do there.
		const inApp = otherTab && navigator.userAgent.includes("TedixDesktop/");
		return (
			<AccountLoginFrame
				title="Sign in"
				flowReady
				description={
					inApp
						? "Checking your email link. Tedix opens with your account in a moment."
						: otherTab
							? "Continue in the tab where you opened the email link. Check that Tedix opens there."
							: "This sign-in request expired. Start again to get a new link."
				}
			>
				<Button type="button" onClick={() => window.location.replace("/")}>
					{otherTab && !inApp ? "Return to Tedix" : "Start sign-in again"}
				</Button>
			</AccountLoginFrame>
		);
	}
	return (
		<AccountLoginFrame
			title={title}
			description={description}
			flowReady={flowReady}
			continuing={preparing}
			stalled={
				!preparing && (error || (stalled && !verified)) ? (
					<SignInStalled error={error} openedUrl={openedUrl} />
				) : undefined
			}
			error={error}
		>
			<TedixSignUpOrInFlow
				key={retries}
				logger={logger}
				redirectUrl={redirectUrl}
				onReady={() => setFlowReady(true)}
				onSuccess={(event) => {
					setVerified(true);
					continueAfterAuthentication(event.detail.sessionJwt);
				}}
			/>
		</AccountLoginFrame>
	);
}
