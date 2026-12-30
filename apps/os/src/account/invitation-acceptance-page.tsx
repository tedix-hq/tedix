import { Button } from "@/components/kumo/button";
import { IdentityJourneyFrame } from "./identity-journey";
import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";
import { buildBrokerStartPath } from "@/shared/session-status";
import { useDescope } from "@descope/react-sdk/flows";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import { useEffect, useRef, useState } from "react";
import { TedixDescopeProvider } from "@/shared/descope-provider";
import { getAuthenticatedOsApi, prepareFirstOsOrganization } from "@/lib/api";
import { useDocumentTitle } from "@/lib/use-document-title";
import { TedixSignUpOrInFlow } from "./descope-sign-up-or-in-flow";

function jwtSubject(token: string): string | undefined {
	const subject = decodeUnverifiedJwtClaims(token)?.sub;
	return typeof subject === "string" && subject.length > 0
		? subject
		: undefined;
}

type InvitationTarget = {
	memberId: string;
	tenantId: string;
};

function invitationTarget(url: URL): InvitationTarget | undefined {
	const memberId = url.searchParams.get("member_id");
	const tenantId = url.searchParams.get("tenant_id");
	return memberId && tenantId ? { memberId, tenantId } : undefined;
}

function recoveryUrl(target: InvitationTarget): string {
	const url = new URL("/invite", window.location.origin);
	url.searchParams.set("member_id", target.memberId);
	url.searchParams.set("tenant_id", target.tenantId);
	return url.toString();
}

function openOrganizations(): void {
	window.location.replace(
		buildBrokerStartPath("/auth/session-broker", {
			redirectTo: "/account/organizations",
		}),
	);
}

/** A failed read counts as signed out: the sign-in page still lets them in. */
async function hasTedixSession(): Promise<boolean> {
	const response = await fetch("/auth/session-broker/status", {
		credentials: "same-origin",
	}).catch(() => null);
	const status: { authenticated?: boolean } | null = response?.ok
		? await response.json().catch(() => null)
		: null;
	return status?.authenticated === true;
}

function InvitationAcceptanceContent() {
	useDocumentTitle("Accept invitation");
	const descope = useDescope();
	const started = useRef(false);
	const [error, setError] = useState<string | null>(null);
	const [joined, setJoined] = useState(false);
	const [recoveryTarget, setRecoveryTarget] = useState<InvitationTarget | null>(
		null,
	);

	const finishInvitation = async (
		target: InvitationTarget,
		initialSessionJwt: string,
		descopeUserId: string,
	) => {
		// Persist the membership immediately after Descope proves the invitee's
		// identity. Tenant selection and the product-session broker are useful
		// follow-up steps, but they must not turn a valid invitation into a
		// permanently-pending D1 record when either is interrupted.
		await getAuthenticatedOsApi(initialSessionJwt).members.acceptInvitation({
			memberId: target.memberId,
			descopeUserId,
		});

		const selected = await descope.selectTenant(target.tenantId);
		if (!selected.ok)
			throw new Error(
				"We could not open the organization you were invited to. Ask for a new invitation.",
			);
		const sessionJwt = selected.data?.sessionJwt;
		if (!sessionJwt)
			throw new Error(
				"Sign-in did not return a session for this organization. Try the invitation link again.",
			);

		// The selected tenant claim lets the normal organization sync repair any
		// partial prior provisioning before the broker issues its product session.
		await prepareFirstOsOrganization(sessionJwt);
		// An emailed link alone never signs a browser in to Tedix, so without a
		// session here the sign-in form comes next. Say first that joining worked.
		if (await hasTedixSession()) openOrganizations();
		else setJoined(true);
	};

	useEffect(() => {
		const inviteUrl = new URL(window.location.href);
		const token = inviteUrl.searchParams.get("t");
		const target = invitationTarget(inviteUrl);
		if (!target) {
			setError(
				"This invitation link is incomplete. Ask your administrator for a new invitation.",
			);
			return;
		}
		if (!token) {
			setRecoveryTarget(target);
			return;
		}
		if (started.current) return;
		started.current = true;

		// `magicLink.verify` is the SDK equivalent of Descope's Verify Token
		// flow action. It replaces any browser-held CTO session with the identity
		// proved by the invitation token, then the broker derives a host-only
		// product session and D1 synchronizes the invited membership.
		void descope.magicLink.verify(token).then(
			async (result) => {
				if (!result.ok || !result.data?.sessionJwt) {
					setRecoveryTarget(target);
					return;
				}
				const descopeUserId =
					result.data.user?.userId ?? jwtSubject(result.data.sessionJwt);
				if (!descopeUserId) {
					setError(IDENTITY_JOURNEY_COPY.errors.invitedIdentity);
					return;
				}
				try {
					await finishInvitation(target, result.data.sessionJwt, descopeUserId);
				} catch {
					setRecoveryTarget(target);
					setError(
						"We verified your invitation. Sign in again to finish joining.",
					);
				}
			},
			() => {
				setRecoveryTarget(target);
			},
		);
	}, [descope]);

	if (joined) {
		return (
			<IdentityJourneyFrame
				title="You have joined the organization"
				description="Sign in with the email address that received the invitation to open it."
			>
				<Button type="button" className="w-full" onClick={openOrganizations}>
					Sign in
				</Button>
			</IdentityJourneyFrame>
		);
	}
	if (recoveryTarget) {
		return (
			<IdentityJourneyFrame
				title="Finish joining your organization"
				description="Sign in with the email address that received the invitation."
				error={error}
			>
				<TedixSignUpOrInFlow
					redirectUrl={recoveryUrl(recoveryTarget)}
					onSuccess={(event) => {
						const sessionJwt = event.detail.sessionJwt;
						const descopeUserId = jwtSubject(sessionJwt);
						if (!descopeUserId) {
							setError(IDENTITY_JOURNEY_COPY.errors.invitedIdentity);
							return;
						}
						setError(null);
						void finishInvitation(
							recoveryTarget,
							sessionJwt,
							descopeUserId,
						).catch(() => {
							setError(
								"We could not finish joining the organization. Please sign in again to retry.",
							);
						});
					}}
				/>
			</IdentityJourneyFrame>
		);
	}
	return (
		<IdentityJourneyFrame
			title={error ? "Unable to join" : "Accepting your invitation"}
			description={error ?? "Signing you in…"}
			loading={!error}
			loadingLabel="Accepting your invitation…"
		>
			{error ? (
				<a href="/account/organizations">View your organizations</a>
			) : null}
		</IdentityJourneyFrame>
	);
}

export function InvitationAcceptancePage() {
	return (
		<TedixDescopeProvider>
			<InvitationAcceptanceContent />
		</TedixDescopeProvider>
	);
}
