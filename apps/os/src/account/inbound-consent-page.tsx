import { Loader } from "@/components/kumo/loader";
import { useDescope } from "@descope/react-sdk/flows";
import { useEffect, useState } from "react";
import { TedixDescopeProvider } from "@/shared/descope-provider";
import { useDocumentTitle } from "@/lib/use-document-title";
import { TedixBrandLogo } from "@/shared/tedix-brand";
import {
	InboundConsentFlow,
	InboundConsentSignIn,
} from "./inbound-consent-flow";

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
