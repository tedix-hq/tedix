import { Loader } from "@/components/kumo/loader";
import { resolveOsTenant } from "@/shared/os-tenant";
import { Button } from "@/components/kumo/button";
import type { ReactNode } from "react";
import { useEffect } from "react";
import {
	disposeOsCapabilities,
	installOsCapabilityPageLifecycle,
	installOsRealtimeWakeProbes,
} from "@/lib/capability-lifecycle";
import { openChatDrafts } from "@/lib/chat-draft-storage";
import { sendWaitingChats } from "@/lib/workspace-chat-waiting";
import { clearUnownedWorkRunDrafts } from "@/lib/work-run-drafts";
import { OsIdentityContext } from "@/lib/os-identity-context";
import {
	isSampleMemberHost,
	SAMPLE_MEMBER_IDENTITY,
} from "@/shared/sample-member";
import {
	type BrokerPrefix,
	buildBrokerStartPath,
	clearSilentOsResumeAttempt,
	hasAttemptedSilentOsResume,
	isDescopeFlowContinuation,
	markSilentOsResumeAttempted,
	shouldAttemptSilentOsResume,
	useOsBrokerSessionStatus,
} from "@/shared/session-status";
import { TedixBrandMark } from "@/shared/tedix-brand";

declare const __OS_FIXTURE_API__: boolean;
declare const __SAMPLE_DATA__: boolean;

const LOCAL_IDENTITY = {
	name: "Local Owner",
	email: "owner@localhost.invalid",
	subject: "local",
};

function OsCapabilityLifecycleBoundary({ children }: { children: ReactNode }) {
	useEffect(() => {
		clearUnownedWorkRunDrafts();
		const removePageLifecycle = installOsCapabilityPageLifecycle(window);
		const removeWakeProbes = installOsRealtimeWakeProbes(
			window,
			() => document.visibilityState,
		);
		return () => {
			removeWakeProbes();
			removePageLifecycle();
			disposeOsCapabilities();
		};
	}, []);
	return children;
}

function BrokerSessionBoundary({
	children,
	brokerPrefix,
	ownLogin,
	renderLogin,
}: {
	children: ReactNode;
	brokerPrefix: BrokerPrefix;
	ownLogin: boolean;
	renderLogin: (brokerPrefix: BrokerPrefix) => ReactNode;
}) {
	const {
		status,
		unavailable,
		retryStatus,
		redirectStarted,
		resumeThroughBroker,
		preservedStatus,
		renewalFailed,
		accountChanged,
	} = useOsBrokerSessionStatus(brokerPrefix, ownLogin);
	// Silent session resume: a browser holding a valid central Descope refresh
	// cookie but no host product session gets ONE unattended pass through the
	// broker before any login form renders. Loop safety is structural, not
	// hopeful: a failed pass lands on the central login page (or, with
	// `ownLogin`, back on this page) or returns with
	// `?error` (which shouldAttemptSilentOsResume rejects), and the
	// sessionStorage guard caps the attempt at once per tab session regardless.
	const hasBrokerError = new URL(window.location.href).searchParams.has(
		"error",
	);
	// A magic-link continuation must mount the login flow immediately: the
	// pending Descope execution verifies only once the flow web component
	// resumes it, and its one-time token is minutes-lived. Any broker bounce
	// first would strip the parameters and discard the authentication.
	const flowContinuation = isDescopeFlowContinuation(window.location.href);
	const silentResume =
		!preservedStatus?.authenticated &&
		status !== null &&
		shouldAttemptSilentOsResume(
			status,
			hasBrokerError || flowContinuation,
			hasAttemptedSilentOsResume(window.sessionStorage),
		);

	useEffect(() => {
		if (!status) return;
		if (status.authenticated) {
			// A working session re-arms the guard so the NEXT signed-out visit in
			// this tab (e.g. after logout) gets its own single silent attempt.
			clearSilentOsResumeAttempt(window.sessionStorage);
			return;
		}
		if (!silentResume) return;
		markSilentOsResumeAttempted(window.sessionStorage);
		resumeThroughBroker();
	}, [resumeThroughBroker, silentResume, status]);

	if (flowContinuation && !status?.authenticated) {
		return renderLogin(brokerPrefix);
	}
	if (unavailable && !preservedStatus?.authenticated) {
		return (
			<main className="centered-state" role="alert">
				<TedixBrandMark />
				<p>We couldn't verify your Tedix session.</p>
				<p>This does not mean your session expired or your access changed.</p>
				<Button type="button" variant="outline" onClick={retryStatus}>
					Try again
				</Button>
			</main>
		);
	}
	if (
		accountChanged ||
		(!preservedStatus?.authenticated &&
			(!status || status.renewalRequired || redirectStarted || silentResume))
	) {
		return (
			<main className="centered-state" aria-busy="true">
				<TedixBrandMark />
				<Loader size="base" />
				<p>Opening Tedix…</p>
			</main>
		);
	}
	if (!preservedStatus?.authenticated) {
		return renderLogin(brokerPrefix);
	}
	// Before any chat below reads its unsent message.
	if (brokerPrefix === "/auth/session-broker" && preservedStatus.subject) {
		openChatDrafts(preservedStatus.subject);
		sendWaitingChats();
	}
	return (
		<OsIdentityContext.Provider
			value={{
				...(preservedStatus.user ?? { name: "Tedix member", email: "" }),
				subject: preservedStatus.subject,
			}}
		>
			{renewalFailed && (
				<div
					role="alert"
					className="fixed inset-x-4 top-4 z-50 mx-auto flex w-fit flex-wrap items-center gap-2 rounded-lg border border-kumo-line bg-kumo-base p-3 shadow-lg type-tedix-control"
				>
					<p>
						We couldn't renew your session. Sign in again, then return to this
						tab.
					</p>
					<Button
						variant="outline"
						size="sm"
						render={
							<a
								href={buildBrokerStartPath(brokerPrefix)}
								target="_blank"
								rel="noopener"
							/>
						}
					>
						Sign in again
					</Button>
				</div>
			)}
			{children}
		</OsIdentityContext.Provider>
	);
}

export function SessionBoundary({
	children,
	broker = "product",
	ownLogin = false,
	renderLogin,
}: {
	children: ReactNode;
	broker?: "product" | "cli";
	/**
	 * Always sign in through `renderLogin`. Without it, a first signed-out visit
	 * ends on the central login page, which cannot say what the person opened.
	 */
	ownLogin?: boolean;
	renderLogin: (brokerPrefix: BrokerPrefix) => ReactNode;
}) {
	// Zero-account local lane: a local host mounts no Descope at all — the
	// Vite dev middleware answers /api/* from fixtures and identity is
	// synthetic, so the boundary is a pass-through. (Session-lifecycle work
	// for deployed hosts builds on top of this guard; keep it first.)
	const host = resolveOsTenant(window.location.hostname);
	if (host.kind === "local") {
		const identity =
			__OS_FIXTURE_API__ &&
			__SAMPLE_DATA__ &&
			isSampleMemberHost(window.location.hostname)
				? SAMPLE_MEMBER_IDENTITY
				: LOCAL_IDENTITY;
		openChatDrafts(identity.subject);
		sendWaitingChats();
		return (
			<OsCapabilityLifecycleBoundary>
				<OsIdentityContext.Provider value={identity}>
					{children}
				</OsIdentityContext.Provider>
			</OsCapabilityLifecycleBoundary>
		);
	}
	const brokerPrefix =
		broker === "cli" ? "/cli/session-broker" : "/auth/session-broker";
	return (
		<OsCapabilityLifecycleBoundary>
			<BrokerSessionBoundary
				brokerPrefix={brokerPrefix}
				ownLogin={ownLogin}
				renderLogin={renderLogin}
			>
				{children}
			</BrokerSessionBoundary>
		</OsCapabilityLifecycleBoundary>
	);
}
