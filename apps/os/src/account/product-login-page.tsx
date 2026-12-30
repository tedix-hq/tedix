import { Loader } from "@/components/kumo/loader";
import { Link } from "@/components/kumo/link";
import { useDescope } from "@descope/react-sdk/flows";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { clearStoredAppFiles } from "@/shared/app-files-cache";
import {
	emailedDesktopAppLink,
	emailedLinkTarget,
	resolveProductLoginIntent,
} from "@/account/product-login-routing";
import { buildBrokerStartPath } from "@/shared/session-status";
import { postSessionTokenForm } from "@/account/identity-journey";
import { useDocumentTitle } from "@/lib/use-document-title";
import {
	AccountAuthProvider,
	CredentialPostLoginScreen,
} from "./account-login-primitives";
import { TedixBrandMark } from "@/shared/tedix-brand";

function IntentlessLoginRedirect() {
	useEffect(() => {
		// /login only means something with a broker intent. People land here
		// intentless from bookmarks and old links; hand them the real front
		// door instead of a dead end.
		window.location.replace("/");
	}, []);
	return (
		<main className="centered-state" aria-busy="true">
			<TedixBrandMark />
			<Loader size="base" />
			<p>Taking you to sign-in…</p>
			<Link href="/">Return to Tedix OS</Link>
		</main>
	);
}

/** The Tedix desktop app adds this name to its browser identification. */
const inDesktopApp = () => navigator.userAgent.includes("TedixDesktop/");

/**
 * The desktop app loads `/login#desktop-sign-in=<token>` after the person
 * signed in in their normal browser. The token is a one-time Descope sign-in
 * token; verifying it here starts this window's own session.
 */
function desktopSignInToken(): string | null {
	if (!inDesktopApp()) return null;
	return new URLSearchParams(window.location.hash.slice(1)).get(
		"desktop-sign-in",
	);
}

function FinishDesktopSignIn({ token }: { token: string }) {
	const descope = useDescope();
	const started = useRef(false);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (started.current) return;
		started.current = true;
		// The app names the sign-in it started; older apps do not.
		const intent = resolveProductLoginIntent(window.location.href);
		// The token must not stay in the address or the history.
		window.history.replaceState(null, "", "/login");
		void descope.magicLink.verify(token).then(
			(result) => {
				const sessionJwt = result.ok ? result.data?.sessionJwt : undefined;
				if (!sessionJwt) return setFailed(true);
				// Hand the new session to the broker the way every sign-in here
				// does. Without it the broker picks from the cookies this window
				// already holds, and an earlier account in the app can win.
				postSessionTokenForm(
					intent?.authorizeUrl ??
						buildBrokerStartPath("/auth/session-broker", { redirectTo: "/" }),
					sessionJwt,
				);
			},
			() => setFailed(true),
		);
	}, [descope, token]);
	return (
		<main className="centered-state" aria-busy={failed ? undefined : true}>
			<TedixBrandMark />
			{failed ? (
				<>
					<p role="alert" className="max-w-sm">
						The Tedix app could not finish signing in. The step from your
						browser works once and for two minutes. To try again, choose Sign In
						with Browser in the Tedix menu.
					</p>
					<Link href="/">Back to sign-in</Link>
				</>
			) : (
				<>
					<Loader size="base" />
					<p>Finishing sign-in…</p>
				</>
			)}
		</main>
	);
}

/**
 * The Tedix app asked for this link, so only the app can finish it. The
 * sign-in flow is not mounted here, which leaves the link unused for the app.
 */
function OpenDesktopApp({ appLink }: { appLink: string }) {
	const lastAttempt = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (lastAttempt.current === appLink) return;
		lastAttempt.current = appLink;
		window.location.assign(appLink);
	}, [appLink]);
	return (
		<main className="centered-state">
			<TedixBrandMark />
			<Text as="h1" role="title" weight="semibold">
				Sign in to the Tedix app
			</Text>
			<p className="max-w-sm">
				The Tedix app opens and shows your account. You can then close this tab.
				If the app did not open, use the button.
			</p>
			<Button
				className="max-w-full justify-center"
				onClick={() => window.location.assign(appLink)}
			>
				Open the Tedix app
			</Button>
			<Button variant="link" onClick={() => window.location.replace("/")}>
				Use this browser instead
			</Button>
		</main>
	);
}

export function ProductLoginPage() {
	useDocumentTitle("Sign in");
	// Whoever signs in here next does not start with app files the previous
	// session left on this device.
	useEffect(() => void clearStoredAppFiles(), []);
	const [desktopToken, setDesktopToken] = useState(desktopSignInToken);
	// When this page is already open at /login, the app's hand-over changes
	// only the part after "#", which does not reload the page.
	useEffect(() => {
		const read = () => {
			const token = desktopSignInToken();
			if (token) setDesktopToken(token);
		};
		window.addEventListener("hashchange", read);
		return () => window.removeEventListener("hashchange", read);
	}, []);
	if (desktopToken)
		return (
			<AccountAuthProvider>
				<FinishDesktopSignIn key={desktopToken} token={desktopToken} />
			</AccountAuthProvider>
		);
	// The app's finish load arrived without its token: say so instead of
	// quietly showing the sign-in form.
	if (
		inDesktopApp() &&
		new URL(window.location.href).searchParams.has("attempt")
	)
		return (
			<main className="centered-state">
				<TedixBrandMark />
				<p role="alert">
					The Tedix app did not receive the sign-in from your browser. To try
					again, choose Sign In with Browser in the Tedix menu.
				</p>
				<Link href="/">Back to sign-in</Link>
			</main>
		);
	const appLink =
		!inDesktopApp() && emailedDesktopAppLink(window.location.href);
	if (appLink) return <OpenDesktopApp appLink={appLink} />;
	const intent = resolveProductLoginIntent(window.location.href);
	if (!intent) return <IntentlessLoginRedirect />;
	return (
		<AccountAuthProvider>
			<CredentialPostLoginScreen
				title="Sign in"
				description={
					new URLSearchParams(window.location.search).get("organization") ===
					"1"
						? "Tedix couldn’t verify access with your current session. Even if you can still see your organization list, sign in with an account that has access to this organization."
						: "Sign in to continue to Tedix. Tedix Cloud is in private beta: you need an approved waitlist signup or an invitation from a team."
				}
				redirectUrl={emailedLinkTarget(
					window.location.href,
					navigator.userAgent,
				)}
				prepareOrganization={!intent.skipOrganizationPreparation}
				buildAction={() => intent.authorizeUrl}
			/>
		</AccountAuthProvider>
	);
}
