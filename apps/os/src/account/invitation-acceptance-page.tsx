import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { IdentityJourneyFrame } from "./identity-journey";
import { IDENTITY_JOURNEY_COPY } from "@/shared/identity-journey-copy";
import { resolveOsPlatformDomain } from "@/shared/os-tenant";
import {
	type BrokerStatus,
	buildBrokerStartPath,
	isDescopeFlowContinuation,
} from "@/shared/session-status";
import { useDescope } from "@descope/react-sdk/flows";
import { decodeUnverifiedJwtClaims } from "@tedix/auth/web";
import { useEffect, useRef, useState } from "react";
import { TedixDescopeProvider } from "@/shared/descope-provider";
import { getAuthenticatedOsApi, prepareFirstOsOrganization } from "@/lib/api";
import { orpcErrorCode } from "@/lib/orpc-error";
import { signOut } from "@/lib/sign-out-cleanup";
import { useDocumentTitle } from "@/lib/use-document-title";
import { buildTenantOsUrl } from "./launcher-routing";
import { TedixSignUpOrInFlow } from "./descope-sign-up-or-in-flow";

const ORGANIZATIONS_PATH = "/account/organizations";
const SIGN_IN_WITH_INVITED_ADDRESS =
	"Sign in with the email address that received the invitation.";

function jwtClaim(token: string, claim: "sub" | "email"): string | undefined {
	const value = decodeUnverifiedJwtClaims(token)?.[claim];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

type InvitationTarget = {
	memberId: string;
	tenantId: string;
};

type Step =
	| { kind: "checking" }
	| { kind: "signIn"; target: InvitationTarget; description: string }
	| {
			kind: "joined";
			organizationName: string;
			email: string;
			/** Opens this organization once the right person is signed in. */
			openPath: string;
			/** The browser is still signed in to Tedix as someone else. */
			otherAccount?: string;
	  }
	| { kind: "stopped"; description: string; retry?: boolean };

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

/**
 * Everyone also has a personal organization, so the plain list would ask a new
 * colleague to choose. The list opens `returnTo` by itself, and only when the
 * signed-in person may open that organization.
 */
function organizationPath(slug: string): string {
	const { hostname } = window.location;
	const target = buildTenantOsUrl(slug, resolveOsPlatformDomain(hostname));
	return target && new URL(target).hostname.endsWith(`.${hostname}`)
		? `${ORGANIZATIONS_PATH}?${new URLSearchParams({ returnTo: target })}`
		: ORGANIZATIONS_PATH;
}

function openOrganization(path: string): void {
	window.location.replace(
		buildBrokerStartPath("/auth/session-broker", { redirectTo: path }),
	);
}

/** A failed read counts as signed out: the sign-in page still lets them in. */
async function tedixSession(): Promise<BrokerStatus | null> {
	const response = await fetch("/auth/session-broker/status", {
		credentials: "same-origin",
	}).catch(() => null);
	const status: BrokerStatus | null = response?.ok
		? await response.json().catch(() => null)
		: null;
	return status?.authenticated === true ? status : null;
}

/**
 * The API gives the same answer for another person's invitation and for one
 * that does not exist, so the text names both and confirms neither.
 */
function refusedInvitation(error: unknown, signedInAs?: string): string | null {
	const code = orpcErrorCode(error);
	if (code === "NOT_FOUND" && signedInAs)
		return `You signed in as ${signedInAs}. This invitation is for another email address, or it was withdrawn. Try the address that received it, or ask the person who invited you for a new one.`;
	if (code === "NOT_FOUND" || code === "CONFLICT")
		return "This invitation was withdrawn or is no longer valid. Ask the person who invited you for a new one.";
	return null;
}

function OrganizationsLink() {
	return (
		<p>
			Already joined?{" "}
			<Link href={ORGANIZATIONS_PATH}>Open your organizations</Link>
		</p>
	);
}

function InvitationAcceptanceContent() {
	useDocumentTitle("Accept invitation");
	const descope = useDescope();
	const started = useRef(false);
	const [step, setStep] = useState<Step>({ kind: "checking" });
	/** Why the last sign-in on this page did not finish joining. */
	const [problem, setProblem] = useState<string | null>(null);
	const [signInAttempt, setSignInAttempt] = useState(0);

	const finishInvitation = async (
		target: InvitationTarget,
		initialSessionJwt: string,
		descopeUserId: string,
	) => {
		// Persist the membership immediately after Descope proves the invitee's
		// identity. Tenant selection and the product-session broker are useful
		// follow-up steps, but they must not turn a valid invitation into a
		// permanently-pending D1 record when either is interrupted.
		const { data: member } = await getAuthenticatedOsApi(
			initialSessionJwt,
		).members.acceptInvitation({ memberId: target.memberId, descopeUserId });

		const selected = await descope.selectTenant(target.tenantId);
		const sessionJwt = selected.data?.sessionJwt;
		if (!selected.ok || !sessionJwt)
			throw new Error("The invited organization could not be selected.");

		// The selected tenant claim lets the normal organization sync repair any
		// partial prior provisioning before the broker issues its product session.
		const { organization } = await prepareFirstOsOrganization(sessionJwt);
		const openPath = organizationPath(organization.slug);
		// An emailed link alone never signs a browser in to Tedix. Without a
		// session here, or with someone else's, say first that joining worked:
		// the other account's organizations would not list this one.
		const session = await tedixSession();
		if (session?.subject === descopeUserId) return openOrganization(openPath);
		setStep({
			kind: "joined",
			organizationName: organization.name,
			email: member.email,
			openPath,
			otherAccount: session
				? session.user?.email || "another account"
				: undefined,
		});
	};

	useEffect(() => {
		const inviteUrl = new URL(window.location.href);
		const token = inviteUrl.searchParams.get("t");
		const target = invitationTarget(inviteUrl);
		if (!target) {
			setStep({
				kind: "stopped",
				description:
					"This invitation link is incomplete. Open the whole link from the email, or ask the person who invited you for a new one.",
			});
			return;
		}
		const askToSignIn = (description = SIGN_IN_WITH_INVITED_ADDRESS) =>
			setStep({ kind: "signIn", target, description });
		if (!token) {
			askToSignIn();
			return;
		}
		if (started.current) return;
		started.current = true;

		const couldNotCheck = () =>
			setStep({
				kind: "stopped",
				description:
					"We could not check your invitation. Check your internet connection, then try again.",
				retry: true,
			});
		// `magicLink.verify` is the SDK equivalent of Descope's Verify Token
		// flow action. It replaces any browser-held CTO session with the identity
		// proved by the invitation token, then the broker derives a host-only
		// product session and D1 synchronizes the invited membership.
		void descope.magicLink.verify(token).then(async (result) => {
			if (!result.ok || !result.data?.sessionJwt) {
				// The token can also come from a sign-in email that this page's own
				// form sent. The form continues that sign-in itself.
				if (isDescopeFlowContinuation(inviteUrl.href)) askToSignIn();
				else if (!result.code || result.code === 429 || result.code >= 500)
					couldNotCheck();
				else
					askToSignIn(
						"This link has expired or was already used. To finish joining, sign in with the email address that received the invitation.",
					);
				return;
			}
			const { sessionJwt, user } = result.data;
			const descopeUserId = user?.userId ?? jwtClaim(sessionJwt, "sub");
			if (!descopeUserId) {
				setStep({
					kind: "stopped",
					description: IDENTITY_JOURNEY_COPY.errors.invitedIdentity,
				});
				return;
			}
			try {
				await finishInvitation(target, sessionJwt, descopeUserId);
			} catch (failure) {
				const refused = refusedInvitation(failure);
				if (refused) setStep({ kind: "stopped", description: refused });
				else
					askToSignIn(
						"We verified your email address but could not finish joining. Sign in again to finish.",
					);
			}
		}, couldNotCheck);
	}, [descope]);

	if (step.kind === "joined") {
		const { organizationName, email, openPath, otherAccount } = step;
		return (
			<IdentityJourneyFrame
				title={`${IDENTITY_JOURNEY_COPY.invitation.joined} ${organizationName}`}
				description={
					otherAccount
						? `This browser is signed in as ${otherAccount}. To open ${organizationName}, sign out, then sign in as ${email}.`
						: `Sign in as ${email} to open it.`
				}
			>
				<Button
					type="button"
					className="w-full"
					onClick={() =>
						otherAccount ? void signOut() : openOrganization(openPath)
					}
				>
					{otherAccount ? "Sign out" : "Sign in"}
				</Button>
			</IdentityJourneyFrame>
		);
	}
	if (step.kind === "signIn") {
		return (
			<IdentityJourneyFrame
				title={IDENTITY_JOURNEY_COPY.invitation.signIn}
				description={step.description}
			>
				{problem ? <p role="alert">{problem}</p> : null}
				<TedixSignUpOrInFlow
					// A finished form cannot be used again: another address needs a new one.
					key={signInAttempt}
					redirectUrl={recoveryUrl(step.target)}
					onSuccess={(event) => {
						const sessionJwt = event.detail.sessionJwt;
						const descopeUserId = jwtClaim(sessionJwt, "sub");
						const askAgain = (reason: string) => {
							setProblem(reason);
							setSignInAttempt((attempt) => attempt + 1);
						};
						if (!descopeUserId) {
							askAgain(IDENTITY_JOURNEY_COPY.errors.invitedIdentity);
							return;
						}
						setProblem(null);
						void finishInvitation(step.target, sessionJwt, descopeUserId).catch(
							(failure) =>
								askAgain(
									refusedInvitation(
										failure,
										jwtClaim(sessionJwt, "email") ?? "another account",
									) ??
										"We could not finish joining the organization. Please sign in again to retry.",
								),
						);
					}}
				/>
				<OrganizationsLink />
			</IdentityJourneyFrame>
		);
	}
	const stopped = step.kind === "stopped" ? step : null;
	return (
		<IdentityJourneyFrame
			title={
				stopped
					? IDENTITY_JOURNEY_COPY.invitation.stopped
					: "Accepting your invitation"
			}
			description={stopped?.description ?? "This takes a few seconds."}
			loading={!stopped}
			loadingLabel="Accepting your invitation…"
		>
			{stopped?.retry ? (
				<Button
					type="button"
					className="w-full"
					onClick={() => window.location.reload()}
				>
					Try again
				</Button>
			) : null}
			{stopped ? <OrganizationsLink /> : null}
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
