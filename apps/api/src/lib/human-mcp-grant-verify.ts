import type {
	VerifyHumanMcpGrantInput,
	VerifySignedHumanMcpGrantInput,
} from "@tedix/api-contract/schemas/mcp-grant";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import {
	listMcpConsentGrants,
	type getMcpConsentGrant,
	finalizeMcpConsentGrant,
} from "@tedix/db/queries/mcp-consent/grants";
import { promoteMcpConsentPending } from "@tedix/db/queries/mcp-consent-pending";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
	withTransientD1ReadRetry,
} from "@tedix/db/utils/d1-retry";
import type { GrantSnapshot } from "./grant-snapshot-cache";
import {
	startGrantVerificationTiming,
	verifyHumanMcpGrantStages,
} from "./grant-verify-stages";
import {
	readGrantState,
	sameCanonicalSet,
	type HumanMcpGrantDecision,
	type SelectedMcpOrganization,
} from "./mcp-grant";
import {
	evaluateInboundClientPolicy,
	parseStoredInboundClientPolicy,
	recordInboundClientVerdict,
} from "./mcp-inbound-client-policy";

const GRANT_FINALIZE_BUDGET_MS = 1_250;

function deny(
	reason: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"],
): HumanMcpGrantDecision {
	return { allowed: false, reason, organizations: [] };
}

// Keep I/O request-local: a pending promise can outlive a disconnected caller.
export async function verifyHumanMcpGrant(
	db: DbClient,
	env: CloudflareEnv,
	input: VerifyHumanMcpGrantInput,
	options: {
		defer?: (promise: Promise<unknown>) => void;
		/**
		 * A replica-backed client, used only when the primary cannot answer the
		 * ledger read. See `verifyHumanMcpGrantStages`.
		 */
		replicaDb?: () => DbClient;
	} = {},
): Promise<HumanMcpGrantDecision> {
	const { mark, route, logTiming } = startGrantVerificationTiming();
	let decision: HumanMcpGrantDecision | undefined;
	const inherited = "inheritExistingGrant" in input;
	let signed: VerifySignedHumanMcpGrantInput | undefined;
	try {
		if (inherited) {
			const found = await inheritExistingGrant(
				db,
				env,
				input,
				options.replicaDb,
			);
			mark("inherit");
			if ("denied" in found) {
				decision = deny(found.denied);
				return decision;
			}
			signed = found.input;
		} else {
			signed = input;
		}
		decision = await verifyHumanMcpGrantStages(
			db,
			env,
			signed,
			mark,
			options.defer,
			options.replicaDb,
			route,
			{ deny, judgeLedger },
		);
		// A replica may not have a consent made moments ago, and a last known
		// snapshot may be minutes old, so either can only confirm access. Any
		// refusal stays a retryable "unavailable".
		if (
			(route.replica || route.lastKnown) &&
			!decision.allowed &&
			decision.reason !== "grant_store_busy" &&
			decision.reason !== "provider_timeout"
		)
			decision = deny("provider_unavailable");
		if (inherited && decision.allowed)
			decision = { ...decision, consentRevision: signed.consentRevision };
		return decision;
	} finally {
		logTiming(
			inherited,
			signed?.selectedTenantIds.length ?? 0,
			input.targetOrganization !== undefined,
			decision,
		);
	}
}

/**
 * A token issued without the consent page's selection: the person signed this
 * client in again and the provider found their existing consent sufficient,
 * so it skipped the consent screen. The person's newest live grant for this
 * exact user, resource and client supplies the revision and organizations,
 * and the token is then judged exactly like a signed one: provider consent
 * `dci` for this client, the grant's approved scopes as the ceiling, live
 * memberships and inbound client policy. A revoked or expired grant is never
 * inherited, so an ended sign-in stays ended. With no grant to inherit, the
 * token's unused provider consent is deleted and the token refused as
 * `provider_consent_missing`, so the client signs in again and this time the
 * consent screen asks which organizations to use.
 */
async function inheritExistingGrant(
	db: DbClient,
	env: CloudflareEnv,
	input: Extract<VerifyHumanMcpGrantInput, { inheritExistingGrant: true }>,
	replicaDb: (() => DbClient) | undefined,
): Promise<
	| { input: VerifySignedHumanMcpGrantInput }
	| {
			denied:
				| "grant_missing"
				| "provider_consent_missing"
				| "provider_unavailable";
	  }
> {
	const key = {
		descopeUserId: input.descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	};
	const primary = await readGrantState("inherit", () =>
		listMcpConsentGrants(db, key),
	).catch(() => undefined);
	// Like the ledger read, a replica may confirm a grant but never deny one.
	const grants =
		primary ??
		(replicaDb
			? await readGrantState("inherit_replica", () =>
					listMcpConsentGrants(replicaDb(), key),
				).catch(() => undefined)
			: undefined);
	const newest = grants?.[0];
	if (!newest) {
		if (!primary) return { denied: "provider_unavailable" };
		return {
			denied: (await releaseTokenConsent(db, env, input))
				? "provider_consent_missing"
				: "grant_missing",
		};
	}
	const { inheritExistingGrant: _, ...token } = input;
	return {
		input: {
			...token,
			consentRevision: newest.revision,
			selectedTenantIds: [...newest.selectedTenantIds],
		},
	};
}

/**
 * Release the provider consent this token names, when it is the person's own
 * and no live sign-in uses its app. A consent already gone is not released
 * again, so a client cannot loop through sign-ins on this path.
 */
export async function releaseTokenConsent(
	db: DbClient,
	env: CloudflareEnv,
	input: { descopeUserId: string; consentId: string },
): Promise<boolean> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return false;
	try {
		const management = getManagementClient({
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		});
		const found = await management.management.inboundApplication.searchConsents(
			{ userId: input.descopeUserId, consentId: input.consentId },
		);
		const consent = found.ok
			? found.data?.find(
					(row) =>
						row.id === input.consentId &&
						row.userId === input.descopeUserId &&
						Boolean(row.appId),
				)
			: undefined;
		if (!consent) return false;
		const { releaseUnusedProviderConsent } =
			await import("./human-mcp-consent");
		return await releaseUnusedProviderConsent(db, env, {
			descopeUserId: input.descopeUserId,
			appId: consent.appId,
		});
	} catch (error) {
		console.warn(
			"[mcp-grant] Provider consent lookup failed",
			error instanceof Error ? error.message : error,
		);
		return false;
	}
}

/** Judge the request's Tedix ledger and memberships; never cached. */
async function judgeLedger(
	db: DbClient,
	input: VerifySignedHumanMcpGrantInput,
	ledger: GrantSnapshot,
	appId: string,
	liveTenants: ReadonlySet<string>,
	hasProviderConsent: boolean,
	effectiveScopes: string[],
	ceiling: readonly string[] | null,
	mark: (stage: string) => void,
	defer: ((promise: Promise<unknown>) => void) | undefined,
	usingFallbackSnapshot: boolean,
	narrowed: boolean,
): Promise<HumanMcpGrantDecision> {
	const { resource } = ledger;
	const key = {
		descopeUserId: input.descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	};
	const grantKey = { ...key, revision: input.consentRevision };
	// The revision and organizations identify one installation. Its original
	// approval remains an immutable ceiling even when the issuer widens a JWT.
	const matchesIdentity = (
		grant: Awaited<ReturnType<typeof getMcpConsentGrant>>,
	) =>
		grant?.appId === appId &&
		grant.revision === input.consentRevision &&
		sameCanonicalSet(grant.selectedTenantIds, input.selectedTenantIds);
	const approvedScopes = ceiling ? [...ceiling] : input.tokenScopes;
	const matchesActive = (
		grant: Awaited<ReturnType<typeof getMcpConsentGrant>>,
	) =>
		matchesIdentity(grant) &&
		sameCanonicalSet(grant!.approvedScopes, approvedScopes);
	const active = matchesActive(ledger.current);
	const pending = active ? null : ledger.pending;
	if (
		!active &&
		(ledger.current ||
			(pending &&
				(pending.revision !== input.consentRevision ||
					pending.appId !== appId ||
					!sameCanonicalSet(
						pending.selectedTenantIds,
						input.selectedTenantIds,
					) ||
					!sameCanonicalSet(pending.approvedScopes, approvedScopes))))
	)
		return deny("selection_mismatch");

	mark("selection");
	if (!input.selectedTenantIds.every((id) => liveTenants.has(id))) {
		return deny("membership_missing");
	}

	const organizations: SelectedMcpOrganization[] = [];
	// A narrowed read holds the explicit target's membership alone; the whole
	// selection was still matched to the signed consent above.
	const judgedTenants = narrowed
		? ledger.memberships.map((membership) => membership.descopeTenantId)
		: input.selectedTenantIds;
	for (const descopeTenantId of judgedTenants) {
		const row = ledger.memberships.find(
			(membership) => membership.descopeTenantId === descopeTenantId,
		);
		if (row?.status !== "active") return deny("membership_missing");
		const client = { mcpServerId: input.mcpServerId, clientId: input.clientId };
		const verdict = evaluateInboundClientPolicy(
			parseStoredInboundClientPolicy(row.inboundClientPolicyJson),
			{ ...client, scopes: effectiveScopes },
		);
		await recordInboundClientVerdict(
			db,
			"grant",
			row.organizationId,
			client,
			verdict,
			defer,
		);
		if (!verdict.allowed) return deny("client_not_allowed");
		const gatewaySlug =
			resource.metadata?.mcpConfig?.multiOrgConsent === true
				? ledger.gateways.get(row.organizationId)?.slug
				: resource.slug;
		// Gateway removal narrows routing, not the installation's consent identity.
		if (!gatewaySlug) continue;
		organizations.push({
			organizationId: row.organizationId,
			descopeTenantId,
			gatewaySlug,
		});
	}
	mark("membership");
	if (organizations.length === 0) {
		return deny("membership_missing");
	}
	// A policy denial must never become an OAuth prompt, even if this token's
	// provider consent or exact ledger revision also no longer exists.
	if (!hasProviderConsent) return deny("provider_consent_missing");
	if (!active && (!pending || pending.expiresAt <= new Date().toISOString()))
		return deny("consent_obsolete");
	// Activating an approval requires a fresh primary snapshot.
	if (pending && usingFallbackSnapshot) return deny("provider_unavailable");
	let finalized: Awaited<ReturnType<typeof getMcpConsentGrant>>;
	try {
		if (pending) {
			await promoteMcpConsentPending(db, {
				...key,
				appId,
				revision: input.consentRevision,
				expectedActiveRevision: pending.expectedActiveRevision,
				selectedTenantIds: input.selectedTenantIds,
				approvedScopes,
			});
		}
		// A concurrent request may already have activated this revision, or a
		// revoke may have won. Only an exact active grant can allow.
		const touchDue = ledger.touchDue && !pending && !usingFallbackSnapshot;
		const finalizeOnce = (label: string, touch: boolean, attempts: number) =>
			withTransientD1ReadRetry(
				label,
				() => finalizeMcpConsentGrant(db, grantKey, touch),
				{
					// Retry only a read that has already returned a transient error.
					attempts,
					delayMs: 50 + Math.floor(Math.random() * 50),
					timeoutMs: GRANT_FINALIZE_BUDGET_MS,
					// This request already read the exact active grant from the
					// primary; a stalled re-check serves that answer, not a busy deny.
					onTimeout: () =>
						active && !pending && !usingFallbackSnapshot
							? (ledger.current ?? undefined)
							: undefined,
				},
			);
		try {
			finalized = await finalizeOnce(
				"mcp_grant.finalize",
				touchDue,
				touchDue ? 1 : 2,
			);
		} catch (error) {
			if (!(
				error instanceof D1ReadTimeoutError || isTransientD1ReadError(error)
			))
				throw error;
			// A busy store clears quickly and the caller cannot tell it from
			// a refusal, so look once more before answering busy. The retry
			// is a plain read: the usage stamp waits for a later request.
			finalized = await finalizeOnce("mcp_grant.finalize_retry", false, 1);
		}
	} catch (error) {
		if (error instanceof D1ReadTimeoutError || isTransientD1ReadError(error))
			return deny("grant_store_busy");
		return deny("provider_unavailable");
	} finally {
		mark("finalize");
	}
	if (!finalized) return deny("consent_obsolete");
	if (!matchesActive(finalized)) return deny("selection_mismatch");
	return {
		allowed: true,
		reason: "active",
		organizations,
		allowedTools: finalized.selectedTools ?? null,
		...(input.supportsConsentScopeCeiling ? { effectiveScopes } : {}),
	};
}
