import { tracing } from "@tedix/worker-kit/tracing";
import type {
	StageHumanMcpConsentInput,
	VerifyHumanMcpGrantInput,
} from "@tedix/api-contract/contracts/organizations";
import type { VerifySignedHumanMcpGrantInput } from "@tedix/api-contract/schemas/mcp-grant";
import {
	allowDescopeClientPartialScopes,
	loadDescopeMcpServer,
	searchDescopeMcpServerClients,
} from "@tedix/auth/aih-client";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import { withTransientD1ReadRetry } from "@tedix/db/utils/d1-retry";
import {
	getMemberByUserId,
	getMembershipsByDescopeTenants,
	getOrganizationAggregatorGateways,
} from "@tedix/db/queries/organization-members";
import {
	getOrganizationByDescopeId,
	isOrganizationOffboarding,
} from "@tedix/db/queries/organizations";
import {
	getMcpConsentResource,
	disableMcpConsentSelection,
	listMcpConsentSelections,
	listMcpConsentGrants,
	getMcpConsentGrant,
	getMcpConsentSelection,
	getMcpConsentPending,
	stageMcpConsentPending,
	promoteMcpConsentPending,
	replaceMcpConsentSelection,
	listMcpConsentSignIns,
	listMcpConsentSignInsForTenant,
	revokeMcpConsentGrant,
	isMcpConsentAppInUse,
	getMcpConsentVerificationState,
	finalizeMcpConsentGrant,
	MAX_MCP_CONSENT_GRANTS_PER_CLIENT,
} from "@tedix/db/queries/mcp-consent";
import type { McpConsentGrantRow } from "@tedix/db/schema/mcp-consent";
import {
	evaluateInboundClientPolicy,
	parseStoredInboundClientPolicy,
	recordInboundClientVerdict,
} from "./mcp-inbound-client-policy";
import { ProviderFactsCache } from "./provider-facts-cache";
import { listAnalyticsAuditActivityWindow } from "@tedix/db/queries/analytics-audit";

export interface SelectedMcpOrganization {
	organizationId: string;
	descopeTenantId: string;
	gatewaySlug: string;
}

export type HumanMcpGrantDecision =
	| {
			allowed: true;
			reason: "active";
			organizations: SelectedMcpOrganization[];
			effectiveScopes?: string[];
			allowedTools?: string[] | null;
			/** Set only when the request inherited an existing grant. */
			consentRevision?: string;
	  }
	| {
			allowed: false;
			reason:
				| "provider_consent_missing"
				| "consent_obsolete"
				| "grant_missing"
				| "selection_mismatch"
				| "client_not_registered"
				| "scope_missing"
				| "membership_missing"
				| "client_not_allowed"
				| "provider_unavailable";
			organizations: [];
	  };

function deny(
	reason: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"],
): HumanMcpGrantDecision {
	return { allowed: false, reason, organizations: [] };
}

function sameCanonicalSet(left: readonly string[], right: readonly string[]) {
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		new Set(right).size === right.length &&
		left.every((value) => right.includes(value))
	);
}

/** Provider-owned permission names are authoritative; attribute scopes are not capabilities. */
async function registeredResourceScopes(
	db: DbClient,
	env: CloudflareEnv,
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>,
	mcpServerId: string,
	resourceUrl?: string,
	deadline?: number,
	resourceOwner?: { resourceUrl: string; resourceUrlOwners: number },
): Promise<Set<string> | null> {
	const server = await loadDescopeMcpServer(
		{
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY!,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		},
		mcpServerId,
		{ deadline },
	);
	if (
		server.id !== mcpServerId ||
		server.type !== "mcp" ||
		!Array.isArray(server.audienceWhitelist) ||
		server.audienceWhitelist.length !== 1 ||
		typeof server.audienceWhitelist[0] !== "string"
	)
		return null;
	const audience = server.audienceWhitelist[0];
	if (resourceUrl !== undefined && audience !== resourceUrl) return null;
	if (resourceOwner) {
		if (
			resourceOwner.resourceUrl !== audience ||
			resourceOwner.resourceUrlOwners !== 1
		)
			return null;
	} else {
		const owner = await readGrantState("resource_owner", () =>
			getMcpConsentResource(db, { resourceUrl: audience }),
		);
		if (
			!owner ||
			owner.appId !== resource.appId ||
			owner.organizationId !== resource.organizationId ||
			owner.metadata?.mcpConfig?.descopeResourceId !== mcpServerId
		)
			return null;
	}
	const approved = server.approvedScopes;
	if (!approved || typeof approved !== "object" || Array.isArray(approved))
		return null;
	const names: string[] = [];
	for (const group of [
		approved.permissionsScopes,
		approved.connectionsScopes,
	]) {
		if (group === undefined) continue;
		if (!Array.isArray(group)) return null;
		for (const scope of group) {
			if (
				!scope ||
				typeof scope !== "object" ||
				typeof scope.name !== "string" ||
				!scope.name.trim()
			)
				return null;
			names.push(scope.name);
		}
	}
	return names.length ? new Set(names) : null;
}

/**
 * Where a sign-in lives, derived from the client's approved callbacks: a
 * loopback redirect means a native app on this machine; anything else is a
 * browser-hosted agent. Unknown stays null rather than guessed.
 */
function signInDevice(client: Record<string, unknown>): string | null {
	const urls = [
		client.approvedCallbackUrls,
		client.redirectUris,
		client.redirect_uris,
	].find((value): value is unknown[] => Array.isArray(value));
	if (!urls) return null;
	const callbacks = urls.filter(
		(url): url is string => typeof url === "string" && URL.canParse(url),
	);
	if (callbacks.length === 0) return null;
	return callbacks.some((url) => {
		const host = new URL(url).hostname;
		return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
	})
		? "app"
		: "browser";
}

async function verifiedHumanClient(
	db: DbClient,
	env: CloudflareEnv,
	clientReference: string,
	resourceUrl: string,
): Promise<{
	appId: string;
	clientId: string;
	clientName: string | null;
	device: string | null;
	mcpServerId: string;
	supportedScopes: Set<string>;
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>;
} | null> {
	const resource = await getMcpConsentResource(db, { resourceUrl });
	const config = resource?.metadata?.mcpConfig;
	const mcpServerId = config?.descopeResourceId;
	if (!resource || typeof mcpServerId !== "string" || !mcpServerId) {
		return null;
	}
	const supportedScopes = await registeredResourceScopes(
		db,
		env,
		resource,
		mcpServerId,
		resourceUrl,
	);
	if (!supportedScopes) return null;
	// Descope redirects expose an app ID even when referrer policy hides client_id.
	// Treat either value only as a lookup key; persist the verified canonical ID.
	const byAppId = /^TPA[A-Za-z0-9_-]{1,252}$/.test(clientReference);
	const clients = await searchDescopeMcpServerClients(env, {
		mcpServerId,
		...(byAppId ? {} : { clientId: clientReference }),
	});
	const matches = clients.filter(
		(client) =>
			client.mcpServerId === mcpServerId &&
			(byAppId
				? client.id === clientReference
				: (client.clientId ?? client.client_id) === clientReference) &&
			(client.clientId ?? client.client_id) &&
			client.status === "verified",
	);
	if (matches.length !== 1) return null;
	return {
		resource,
		appId: matches[0]!.id,
		clientId: (matches[0]!.clientId ?? matches[0]!.client_id)!,
		clientName: matches[0]!.name ?? null,
		device: signInDevice(matches[0]!),
		mcpServerId,
		supportedScopes,
	};
}

/** Read-only presentation data, bound to the signed-in person and verified client. */
export async function getHumanMcpConsentOptions(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { clientId: string; resourceUrl: string },
) {
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	const registered = await verifiedHumanClient(
		db,
		env,
		input.clientId,
		input.resourceUrl,
	);
	if (!registered) return null;
	const key = {
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	};
	const [selection, grants] = await Promise.all([
		getMcpConsentSelection(db, key),
		listMcpConsentGrants(db, key),
	]);
	const active =
		selection?.status === "active" && selection.appId === registered.appId
			? selection
			: null;
	const existingScopes = active
		? [
				...new Set(
					[
						active,
						...grants.filter(
							(grant) =>
								grant.appId === registered.appId &&
								sameCanonicalSet(
									grant.selectedTenantIds,
									active.selectedTenantIds,
								),
						),
					].flatMap((grant) => grant.approvedScopes),
				),
			].filter((scope) => registered.supportedScopes.has(scope))
		: [];
	return {
		supportedScopes: [...registered.supportedScopes],
		existingScopes,
		selectedTenantIds: active?.selectedTenantIds ?? [],
		...(selection?.status === "revoked" && selection.appId === registered.appId
			? { selectionRevoked: true as const }
			: {}),
	};
}

/** Stage one browser decision before Descope creates consent. */
export async function stageHumanMcpConsent(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: StageHumanMcpConsentInput,
): Promise<string | null> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	const registered = await verifiedHumanClient(
		db,
		env,
		input.clientId,
		input.resourceUrl,
	);
	if (!registered) return null;
	if (
		registered.resource.metadata?.mcpConfig?.multiOrgConsent !== true &&
		(input.selectedTenantIds.length !== 1 ||
			input.selectedTenantIds[0] !== registered.resource.descopeTenantId)
	)
		return null;
	if (
		input.approvedScopes.some((scope) => !registered.supportedScopes.has(scope))
	) {
		return null;
	}
	const management = getManagementClient({
		DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
		DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
		DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
	});
	const user = await management.management.user.loadByUserId(descopeUserId);
	if (!user.ok || !user.data) return null;
	if (
		input.approvedScopes.includes("platform:admin") &&
		!user.data.roleNames?.includes("platform-admin")
	)
		return null;
	const liveTenants = new Set(
		(user.data.userTenants ?? []).map((tenant) => tenant.tenantId),
	);
	if (!input.selectedTenantIds.every((id) => liveTenants.has(id))) return null;
	const client = {
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	};
	const rows = await Promise.all(
		input.selectedTenantIds.map(async (tenantId) => {
			const organization = await getOrganizationByDescopeId(db, tenantId);
			// A new consent may not select an organization being offboarded.
			if (!organization || isOrganizationOffboarding(organization.metadata))
				return null;
			const member = await getMemberByUserId(
				db,
				organization.id,
				descopeUserId,
			);
			if (member?.status !== "active") return null;
			const verdict = evaluateInboundClientPolicy(
				organization.metadata?.mcpInboundClientPolicy,
				{ ...client, scopes: input.approvedScopes },
			);
			await recordInboundClientVerdict(
				db,
				"consent",
				organization.id,
				{ ...client, clientName: registered.clientName },
				verdict,
			);
			return verdict.allowed ? organization.id : null;
		}),
	);
	if (rows.some((id) => !id)) return null;
	const gateways = await getOrganizationAggregatorGateways(
		db,
		rows as string[],
	);
	if (
		registered.resource.metadata?.mcpConfig?.multiOrgConsent === true &&
		rows.some((id) => !gateways.get(id!)?.slug)
	)
		return null;
	const key = {
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	};
	// The consent step that follows rejects any narrower selection unless the
	// client allows partial scopes. A failed patch only blocks narrower choices.
	await allowDescopeClientPartialScopes(
		{
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		},
		registered.appId,
	).catch((error) =>
		console.warn(
			"[mcp-grant] Could not allow partial scopes for the client",
			error instanceof Error ? error.message : error,
		),
	);
	const current = await getMcpConsentSelection(db, key);
	const revision = crypto.randomUUID();
	await stageMcpConsentPending(db, {
		...key,
		appId: registered.appId,
		clientName: registered.clientName,
		device: registered.device,
		revision,
		expectedActiveRevision: current?.revision ?? null,
		selectedTenantIds: [...input.selectedTenantIds].sort(),
		approvedScopes: [...input.approvedScopes].sort(),
		selectedTools: input.selectedTools ? [...input.selectedTools].sort() : null,
		expiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
	});
	return revision;
}

/** Explicit revocation advances the fence and removes every grant for the client. */
export async function revokeHumanMcpConsent(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { clientId: string; resourceUrl: string },
): Promise<string | null> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return null;
	const registered = await verifiedHumanClient(
		db,
		env,
		input.clientId,
		input.resourceUrl,
	);
	if (!registered) return null;
	const revision = crypto.randomUUID();
	await replaceMcpConsentSelection(db, {
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
		appId: registered.appId,
		revision,
		status: "revoked",
		selectedTenantIds: [],
		approvedScopes: [],
	});
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: registered.mcpServerId,
		clientId: registered.clientId,
	});
	await releaseUnusedProviderConsent(db, env, {
		descopeUserId,
		appId: registered.appId,
	});
	return revision;
}

/**
 * Delete one person's provider consent for an inbound app once no live Tedix
 * sign-in or staged consent uses it. While that consent covers the requested
 * scopes, the provider skips the consent screen, so every later sign-in of
 * the client would skip choosing organizations and find no grant to reuse.
 * Best effort: an ended sign-in stays ended either way. Returns whether the
 * consent was deleted.
 */
export async function releaseUnusedProviderConsent(
	db: DbClient,
	env: CloudflareEnv,
	key: { descopeUserId: string; appId: string },
): Promise<boolean> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return false;
	try {
		if (await isMcpConsentAppInUse(db, key)) return false;
		const management = getManagementClient({
			DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
			DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
			DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
		});
		const deleted =
			await management.management.inboundApplication.deleteConsents({
				appId: key.appId,
				userIds: [key.descopeUserId],
			});
		if (!deleted.ok) {
			console.warn("[mcp-grant] Provider consent release failed");
			return false;
		}
		forgetHumanMcpProviderFacts({ descopeUserId: key.descopeUserId });
		return true;
	} catch (error) {
		console.warn(
			"[mcp-grant] Provider consent release failed",
			error instanceof Error ? error.message : error,
		);
		return false;
	}
}

function readGrantState<T>(label: string, read: () => Promise<T>): Promise<T> {
	return withTransientD1ReadRetry(`mcp_grant.${label}`, read, {
		delayMs: 150 + Math.floor(Math.random() * 150),
		timeoutMs: 5000,
	});
}

/**
 * What the identity provider said about one exact consent: the resource's
 * registered scopes, the verified client registration, the user's live tenants
 * and admin role, and the consent's granted scopes.
 *
 * Every Connect request used to ask the provider four questions. Under many
 * concurrent agents those reads hit the provider's management rate limit, its
 * retries outlived the edge budget, and every lane saw a 503. The answers
 * change rarely, so a complete, successful set is kept for a short time.
 *
 * Only facts are kept, never a decision and never a pending read: each request
 * still judges its own token scopes and tenants against them, and still reads
 * the Tedix consent ledger and memberships, so a Tedix revoke, switch-off or
 * membership removal takes effect on the next request. A change made only at
 * the provider (consent deleted there, user removed from a tenant there) takes
 * effect within the TTL. Failed or incomplete provider reads are never kept.
 */
interface ProviderGrantFacts {
	supportedScopes: ReadonlySet<string>;
	appId: string;
	consentScopes: ReadonlySet<string> | null;
	liveTenants: ReadonlySet<string>;
	platformAdmin: boolean;
}

const providerFactsCache = new ProviderFactsCache<ProviderGrantFacts>();

/**
 * The MCP edge gives this check 15 s. Provider reads stop retrying in time
 * for the request to answer "retry later" with a 503 instead of being cut off
 * while a Retry-After sleep is still running.
 */
const PROVIDER_DEADLINE_MS = 10_000;

function providerFactsKey(
	input: Pick<
		VerifySignedHumanMcpGrantInput,
		"descopeUserId" | "mcpServerId" | "clientId" | "consentId"
	>,
	resource: { appId: string; organizationId: string | null },
) {
	return JSON.stringify([
		input.descopeUserId,
		input.mcpServerId,
		input.clientId,
		input.consentId,
		resource.appId,
		resource.organizationId,
	]);
}

/** Drop this isolate's provider facts for one user's client, or for all. */
export function forgetHumanMcpProviderFacts(filter?: {
	descopeUserId: string;
	mcpServerId?: string;
	clientId?: string;
}) {
	providerFactsCache.forget(
		filter &&
			((key) => {
				const [userId, mcpServerId, clientId] = JSON.parse(key) as string[];
				return (
					userId === filter.descopeUserId &&
					(filter.mcpServerId === undefined ||
						mcpServerId === filter.mcpServerId) &&
					(filter.clientId === undefined || clientId === filter.clientId)
				);
			}),
	);
}

/** Authorization I/O belongs to this request: an isolate-wide pending promise
 * can outlive its owner after disconnect and strand every subsequent caller.
 * Never retain a pending read or a decision across requests; only the
 * complete provider facts above are kept, for a short time.
 */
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
	// Content-free stage timing: fixed names, durations and counts only. Spans
	// carry the same values but are not queryable from Workers logs, and this
	// check runs on every Connect request.
	const started = Date.now();
	const stages: Record<string, number> = {};
	let last = started;
	const mark = (stage: string) => {
		const now = Date.now();
		stages[`${stage}_ms`] = now - last;
		last = now;
	};
	let decision: HumanMcpGrantDecision | undefined;
	const route = {
		replica: false,
		snapshotReads: 0,
		membershipsLoaded: 0,
		broadFallback: false,
	};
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
			started + PROVIDER_DEADLINE_MS,
			options.defer,
			options.replicaDb,
			route,
		);
		// A replica may not have a consent made moments ago, so it can only
		// confirm access. Any refusal stays a retryable "unavailable".
		if (route.replica && !decision.allowed)
			decision = deny("provider_unavailable");
		if (inherited && decision.allowed)
			decision = { ...decision, consentRevision: signed.consentRevision };
		return decision;
	} finally {
		console.log(
			JSON.stringify({
				_tr: "mcp_grant_timing",
				total_ms: Date.now() - started,
				...stages,
				d1: route.replica ? "replica" : "primary",
				inherited,
				organizations: signed?.selectedTenantIds.length ?? 0,
				explicit_target: input.targetOrganization !== undefined,
				snapshot_reads: route.snapshotReads,
				memberships_loaded: route.membershipsLoaded,
				broad_fallback: route.broadFallback,
				outcome: decision?.allowed ? "allowed" : (decision?.reason ?? "error"),
			}),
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
async function releaseTokenConsent(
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

async function verifyHumanMcpGrantStages(
	db: DbClient,
	env: CloudflareEnv,
	input: VerifySignedHumanMcpGrantInput,
	mark: (stage: string) => void,
	deadline: number,
	defer: ((promise: Promise<unknown>) => void) | undefined,
	replicaDb: (() => DbClient) | undefined,
	route: {
		replica: boolean;
		snapshotReads: number;
		membershipsLoaded: number;
		broadFallback: boolean;
	},
): Promise<HumanMcpGrantDecision> {
	if (!env.DESCOPE_MANAGEMENT_KEY) return deny("provider_unavailable");
	// An explicit routing target loads memberships for that organization only.
	// No match (or an ambiguous one) reads the whole selection once more, so
	// every refusal stays what it was.
	let narrowed = input.targetOrganization !== undefined;
	const readLedger = async (from: DbClient, label: string) => {
		const read = async (targetOrganization: string | undefined) => {
			route.snapshotReads++;
			const state = await readGrantState(label, () =>
				getMcpConsentVerificationState(from, {
					descopeUserId: input.descopeUserId,
					mcpServerId: input.mcpServerId,
					clientId: input.clientId,
					revision: input.consentRevision,
					selectedTenantIds: input.selectedTenantIds,
					...(targetOrganization === undefined ? {} : { targetOrganization }),
				}),
			).catch(() => undefined);
			route.membershipsLoaded += state?.memberships.length ?? 0;
			return state;
		};
		const state = await read(input.targetOrganization);
		if (state && narrowed && state.memberships.length !== 1) {
			narrowed = false;
			route.broadFallback = true;
			return read(undefined);
		}
		return state;
	};
	// The primary answers first, so a revoke is seen on the next request.
	// When the primary cannot answer at all, a replica (well under a second
	// behind) keeps existing installations working instead of refusing every
	// call. Only an allow can come from it, and it never writes: see
	// `verifyHumanMcpGrant` and `judgeLedger`.
	let ledger = await readLedger(db, "snapshot");
	if (ledger === undefined && replicaDb) {
		const replica = replicaDb();
		ledger = await readLedger(replica, "snapshot_replica");
		if (ledger !== undefined) {
			db = replica;
			route.replica = true;
			mark("replica");
		}
	}
	if (ledger === undefined) return deny("provider_unavailable");
	if (!ledger) return deny("membership_missing");
	const resource = ledger.resource;
	if (
		resource.metadata?.mcpConfig?.descopeResourceId !== input.mcpServerId ||
		(resource.metadata?.mcpConfig?.multiOrgConsent !== true &&
			(input.selectedTenantIds.length !== 1 ||
				input.selectedTenantIds[0] !== resource.descopeTenantId))
	)
		return deny("membership_missing");
	mark("resource");

	const { current, pending } = ledger;
	const approval =
		current?.revision === input.consentRevision &&
		sameCanonicalSet(current.selectedTenantIds, input.selectedTenantIds)
			? current
			: pending?.revision === input.consentRevision &&
				  sameCanonicalSet(pending.selectedTenantIds, input.selectedTenantIds)
				? pending
				: null;
	const ceiling =
		input.supportsConsentScopeCeiling && approval
			? [...approval.approvedScopes]
			: null;
	const effectiveScopes = ceiling
		? input.tokenScopes.filter((scope) => ceiling.includes(scope))
		: input.tokenScopes;
	if (effectiveScopes.length === 0) return deny("scope_missing");
	const effectiveInput = { ...input, tokenScopes: effectiveScopes };

	// Platform administration is never served from kept facts: removing the
	// provider role must end it on the next request.
	const cacheable = !effectiveScopes.includes("platform:admin");
	const factsKey = providerFactsKey(input, resource);
	let facts = cacheable ? providerFactsCache.get(factsKey) : null;
	if (facts) {
		mark("provider_cache");
	} else {
		const loaded = await loadProviderFacts(
			db,
			env,
			effectiveInput,
			resource,
			mark,
			deadline,
			ledger.resourceOwner,
		);
		if ("denied" in loaded) return deny(loaded.denied);
		facts = loaded.facts;
		if (cacheable && facts.consentScopes)
			providerFactsCache.set(factsKey, facts);
	}
	// Provider facts may be shared by requests with different tokens, so this
	// request's own scopes are always judged against them here.
	const { supportedScopes, consentScopes, platformAdmin } = facts;
	if (
		effectiveScopes.some((scope) => !supportedScopes.has(scope)) ||
		(effectiveScopes.includes("platform:admin") && !platformAdmin) ||
		(consentScopes &&
			!effectiveScopes.every((scope) => consentScopes.has(scope)))
	)
		return deny("scope_missing");
	const appId = facts.appId;
	const liveTenants = facts.liveTenants;

	return judgeLedger(
		db,
		input,
		resource,
		ledger,
		appId,
		liveTenants,
		consentScopes !== null,
		effectiveScopes,
		ceiling,
		mark,
		defer,
		route.replica,
		narrowed,
	);
}

type ProviderFactsResult =
	| { facts: ProviderGrantFacts }
	| { denied: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"] };

/** Ask the provider every question for one consent, in the existing denial order. */
async function loadProviderFacts(
	db: DbClient,
	env: CloudflareEnv,
	input: VerifySignedHumanMcpGrantInput,
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>,
	mark: (stage: string) => void,
	deadline: number,
	resourceOwner?: { resourceUrl: string; resourceUrlOwners: number },
): Promise<ProviderFactsResult> {
	const deny = (
		reason: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"],
	): ProviderFactsResult => ({ denied: reason });
	try {
		const management = getManagementClient(
			{
				DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
				DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
			},
			{ deadline },
		);
		// Registration and live grant reads are independent. Await all outcomes
		// together, then retain the existing scope-first denial precedence.
		const [scopeResult, clientResult, userResult, consentResult] =
			await tracing.enterSpan(
				"tedix.api.mcp_grant.provider_reads",
				async (span) => {
					const started = Date.now();
					const measure = async <T>(
						phase: "registered_scopes" | "client" | "user" | "consent",
						read: () => Promise<T>,
					): Promise<T> => {
						const start = Date.now();
						try {
							return await read();
						} finally {
							// Fixed phase names and durations only: no identity or grant data.
							span.setAttribute(
								`tedix.mcp_grant.${phase}_ms`,
								Date.now() - start,
							);
						}
					};
					try {
						return await Promise.allSettled([
							measure("registered_scopes", () =>
								registeredResourceScopes(
									db,
									env,
									resource,
									input.mcpServerId,
									undefined,
									deadline,
									resourceOwner,
								),
							),
							measure("client", () =>
								searchDescopeMcpServerClients(
									env,
									{
										mcpServerId: input.mcpServerId,
										clientId: input.clientId,
									},
									{ deadline },
								),
							),
							measure("user", () =>
								management.management.user.loadByUserId(input.descopeUserId),
							),
							measure("consent", () =>
								management.management.inboundApplication.searchConsents({
									userId: input.descopeUserId,
									consentId: input.consentId,
								}),
							),
						]);
					} finally {
						span.setAttribute(
							"tedix.mcp_grant.provider_reads_ms",
							Date.now() - started,
						);
					}
				},
			);
		mark("provider");
		if (scopeResult.status === "rejected") return deny("provider_unavailable");
		const supported = scopeResult.value;
		if (!supported || input.tokenScopes.some((scope) => !supported.has(scope)))
			return deny("scope_missing");
		if (clientResult.status === "rejected") return deny("provider_unavailable");
		const registered = clientResult.value.filter(
			(client) =>
				client.mcpServerId === input.mcpServerId &&
				(client.clientId ?? client.client_id) === input.clientId &&
				client.id &&
				client.status === "verified",
		);
		if (registered.length !== 1) return deny("client_not_registered");
		if (userResult.status === "rejected" || consentResult.status === "rejected")
			return deny("provider_unavailable");
		const appId = registered[0]!.id;
		const user = userResult.value;
		const consents = consentResult.value;
		if (
			!user.ok ||
			!user.data ||
			!consents.ok ||
			!Array.isArray(consents.data)
		) {
			return deny("provider_unavailable");
		}
		if (
			input.tokenScopes.includes("platform:admin") &&
			!user.data.roleNames?.includes("platform-admin")
		)
			return deny("scope_missing");
		const exactConsents = consents.data.filter(
			(record) => record.id === input.consentId,
		);
		if (exactConsents.length > 1) return deny("provider_unavailable");
		const consent = exactConsents[0];
		if (
			consent &&
			(consent.appId !== appId || consent.userId !== input.descopeUserId)
		)
			return deny("selection_mismatch");
		if (consent && !Array.isArray(consent.scopes))
			return deny("provider_unavailable");
		const consentScopes = consent ? new Set(consent.scopes) : null;
		if (
			consentScopes &&
			!input.tokenScopes.every((scope) => consentScopes.has(scope))
		) {
			return deny("scope_missing");
		}
		return {
			facts: {
				supportedScopes: supported,
				appId,
				consentScopes,
				liveTenants: new Set(
					(user.data.userTenants ?? []).map((tenant) => tenant.tenantId),
				),
				platformAdmin: user.data.roleNames?.includes("platform-admin") === true,
			},
		};
	} catch {
		return deny("provider_unavailable");
	}
}

/** Judge the request's Tedix ledger and memberships; never cached. */
async function judgeLedger(
	db: DbClient,
	input: VerifySignedHumanMcpGrantInput,
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>,
	ledger: {
		current: Awaited<ReturnType<typeof getMcpConsentGrant>>;
		pending: Awaited<ReturnType<typeof getMcpConsentPending>>;
		memberships: Awaited<ReturnType<typeof getMembershipsByDescopeTenants>>;
		gateways: Awaited<ReturnType<typeof getOrganizationAggregatorGateways>>;
		touchDue: boolean;
	},
	appId: string,
	liveTenants: ReadonlySet<string>,
	hasProviderConsent: boolean,
	effectiveScopes: string[],
	ceiling: readonly string[] | null,
	mark: (stage: string) => void,
	defer: ((promise: Promise<unknown>) => void) | undefined,
	fromReplica: boolean,
	narrowed: boolean,
): Promise<HumanMcpGrantDecision> {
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
	// Activating a new approval writes, and so needs the primary.
	if (pending && fromReplica) return deny("provider_unavailable");
	let finalized: Awaited<ReturnType<typeof getMcpConsentGrant>> = null;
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
		finalized = await readGrantState("finalize", () =>
			finalizeMcpConsentGrant(
				db,
				grantKey,
				ledger.touchDue && !pending && !fromReplica,
			),
		);
		if (!finalized) return deny("consent_obsolete");
		if (!matchesActive(finalized)) return deny("selection_mismatch");
	} catch {
		return deny("provider_unavailable");
	}
	mark("finalize");
	return {
		allowed: true,
		reason: "active",
		organizations,
		allowedTools: finalized?.selectedTools ?? null,
		...(input.supportsConsentScopeCeiling ? { effectiveScopes } : {}),
	};
}

/** Stored decisions are not issued tokens: report provider consent separately. */
export async function listHumanMcpAuthorizations(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: {
		limit: number;
		offset: number;
		resourceUrl?: string;
		organizationId?: string;
	},
) {
	const resource = input.resourceUrl
		? await getMcpConsentResource(db, { resourceUrl: input.resourceUrl })
		: null;
	const serverId = resource?.metadata?.mcpConfig?.descopeResourceId;
	if (input.resourceUrl && typeof serverId !== "string")
		return { items: [], hasMore: false };
	const activity =
		input.organizationId && resource
			? await listAnalyticsAuditActivityWindow(db, {
					organizationId: input.organizationId,
					appId: resource.appId,
					actorId: descopeUserId,
					startSeconds: Math.floor(Date.now() / 1000) - 86400,
					endSeconds: Math.floor(Date.now() / 1000),
					limit: 100,
				}).catch(() => [])
			: [];
	const rows = await listMcpConsentSelections(db, {
		descopeUserId,
		limit: input.limit + 1,
		offset: input.offset,
		...(typeof serverId === "string" ? { mcpServerId: serverId } : {}),
	});
	const management = env.DESCOPE_MANAGEMENT_KEY
		? getManagementClient(env)
		: null;
	const items = await Promise.all(
		rows.slice(0, input.limit).map(async (row) => {
			let clientName: string | null = null;
			let expiresAt: string | null = null;
			let providerStatus:
				| "present"
				| "missing"
				| "unavailable"
				| "not_checked" =
				row.status === "revoked" ? "not_checked" : "unavailable";
			if (management) {
				const [clients, consents] = await Promise.allSettled([
					searchDescopeMcpServerClients(env, {
						mcpServerId: row.mcpServerId,
						clientId: row.clientId,
					}),
					row.status === "active"
						? management.management.inboundApplication.searchConsents({
								appId: row.appId,
								userId: descopeUserId,
							})
						: Promise.resolve(null),
				]);
				const registered =
					clients.status === "fulfilled"
						? clients.value.filter(
								(client) =>
									client.mcpServerId === row.mcpServerId &&
									(client.clientId ?? client.client_id) === row.clientId &&
									client.id === row.appId &&
									client.status === "verified",
							)
						: [];
				if (registered.length === 1) clientName = registered[0]!.name ?? null;
				if (clients.status === "rejected") {
					console.error("[mcp-grant] Application metadata unavailable");
				}
				if (row.status === "active") {
					if (consents.status === "rejected") {
						console.error(
							"[mcp-grant] Provider consent verification unavailable",
						);
					} else if (
						clients.status === "fulfilled" &&
						consents.value?.ok &&
						Array.isArray(consents.value.data)
					) {
						const matching =
							registered.length === 1
								? consents.value.data.filter(
										(consent) =>
											consent.appId === row.appId &&
											consent.userId === descopeUserId &&
											!consent.blocked &&
											row.approvedScopes.every((scope) =>
												consent.scopes.includes(scope),
											),
									)
								: [];
						// Any non-expiring matching consent keeps this client authorized.
						const unlimited = matching.some((consent) => !consent.ExpireTime);
						const expiry = Math.max(
							0,
							...matching.map((consent) => consent.ExpireTime ?? 0),
						);
						expiresAt =
							!unlimited && expiry > 0
								? new Date(expiry * 1000).toISOString()
								: null;
						providerStatus =
							matching.length && (unlimited || expiry * 1000 > Date.now())
								? "present"
								: "missing";
					}
				}
			}
			const lastCall = activity.find(
				(event) =>
					event.action === "mcp.tool.execute" &&
					!event.errorCode &&
					event.actorType === "user" &&
					event.actorId === descopeUserId &&
					(event.oauthClientId ?? event.clientId) === row.clientId,
			);
			const lastSuccessfulCallAt = lastCall
				? new Date(
						typeof lastCall.timestamp === "number"
							? lastCall.timestamp * 1000
							: lastCall.timestamp,
					).toISOString()
				: null;
			return {
				mcpServerId: row.mcpServerId,
				clientId: row.clientId,
				clientName,
				revision: row.revision,
				status: row.status,
				providerStatus,
				expiresAt,
				lastSuccessfulCallAt,
				selectedTenantIds: row.selectedTenantIds,
				approvedScopes: row.approvedScopes,
				updatedAt: row.updatedAt,
			};
		}),
	);
	return { items, hasMore: rows.length > input.limit };
}

export async function disableHumanMcpAuthorization(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { mcpServerId: string; clientId: string; expectedRevision: string },
) {
	const row = await disableMcpConsentSelection(db, {
		...input,
		descopeUserId,
		revision: crypto.randomUUID(),
	});
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	});
	if (row)
		await releaseUnusedProviderConsent(db, env, {
			descopeUserId,
			appId: row.appId,
		});
	return row?.revision ?? null;
}

/** SQLite CURRENT_TIMESTAMP rows read back without a zone; report ISO. */
function isoTimestamp(value: string | null | undefined): string | null {
	if (!value) return null;
	if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)) {
		const parsed = new Date(`${value.replace(" ", "T")}Z`);
		return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
	}
	return value;
}

type SignInRow = Pick<
	McpConsentGrantRow,
	| "mcpServerId"
	| "clientId"
	| "appId"
	| "revision"
	| "clientName"
	| "device"
	| "selectedTenantIds"
	| "approvedScopes"
	| "createdAt"
	| "lastUsedAt"
>;

function toSignIn(row: SignInRow, serverSlug: string | null) {
	return {
		mcpServerId: row.mcpServerId,
		serverSlug,
		clientId: row.clientId,
		appId: row.appId,
		revision: row.revision,
		clientName: row.clientName,
		device: row.device,
		selectedTenantIds: row.selectedTenantIds,
		approvedScopes: row.approvedScopes,
		createdAt: isoTimestamp(row.createdAt) ?? row.createdAt,
		lastUsedAt: isoTimestamp(row.lastUsedAt),
	};
}

/** Resolve each distinct MCP server once per listing. */
async function signInServerSlugs(
	db: DbClient,
	mcpServerIds: string[],
): Promise<Map<string, string | null>> {
	const slugs = new Map<string, string | null>();
	await Promise.all(
		[...new Set(mcpServerIds)].map(async (id) => {
			const resource = await getMcpConsentResource(db, { mcpServerId: id });
			slugs.set(id, resource?.slug ?? null);
		}),
	);
	return slugs;
}

function signInCapWarning(rows: McpConsentGrantRow[]): boolean {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const key = JSON.stringify([row.mcpServerId, row.clientId]);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.values()].some(
		(count) => count >= MAX_MCP_CONSENT_GRANTS_PER_CLIENT,
	);
}

/** Every live sign-in one person holds, labeled for Settings -> Connections. */
export async function listHumanMcpSignIns(
	db: DbClient,
	descopeUserId: string,
	input: { limit: number; offset: number },
) {
	const rows = await listMcpConsentSignIns(db, descopeUserId, {
		limit: input.limit + 1,
		offset: input.offset,
	});
	const page = rows.slice(0, input.limit);
	const slugs = await signInServerSlugs(
		db,
		page.map((row) => row.mcpServerId),
	);
	return {
		items: page.map((row) => toSignIn(row, slugs.get(row.mcpServerId) ?? null)),
		hasMore: rows.length > input.limit,
		capWarning: signInCapWarning(rows),
	};
}

/**
 * End exactly one installation's sign-in. Other revisions of the same agent
 * client keep their grants; only a revoked selection's own fence moves. After
 * the last one ends, the provider consent goes too, so signing the agent in
 * again asks which organizations to use.
 */
export async function revokeHumanMcpSignIn(
	db: DbClient,
	env: CloudflareEnv,
	descopeUserId: string,
	input: { mcpServerId: string; clientId: string; revision: string },
): Promise<string | null> {
	const key = { descopeUserId, ...input };
	const grant = await getMcpConsentGrant(db, key);
	if (!grant) return null;
	await revokeMcpConsentGrant(db, key);
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	});
	await releaseUnusedProviderConsent(db, env, {
		descopeUserId,
		appId: grant.appId,
	});
	return input.revision;
}

/** Live sign-ins whose organizations include this one, with member identity. */
export async function listOrganizationMcpSignIns(
	db: DbClient,
	organization: { descopeTenantId: string | null },
	input: { limit: number; offset: number },
) {
	if (!organization.descopeTenantId) return { items: [], hasMore: false };
	const rows = await listMcpConsentSignInsForTenant(
		db,
		organization.descopeTenantId,
		{ limit: input.limit + 1, offset: input.offset },
	);
	const page = rows.slice(0, input.limit);
	const slugs = await signInServerSlugs(
		db,
		page.map((row) => row.mcpServerId),
	);
	return {
		items: page.map((row) => ({
			...toSignIn(row, slugs.get(row.mcpServerId) ?? null),
			descopeUserId: row.descopeUserId,
			memberEmail: row.memberEmail,
			memberName: row.memberName,
		})),
		hasMore: rows.length > input.limit,
	};
}

/**
 * An admin ends one member sign-in, but only while that grant still selects
 * this organization's tenant. The member's other sign-ins are untouched.
 */
export async function revokeOrganizationMcpSignIn(
	db: DbClient,
	env: CloudflareEnv,
	organization: { descopeTenantId: string | null },
	descopeUserId: string,
	input: { mcpServerId: string; clientId: string; revision: string },
): Promise<string | null> {
	if (!organization.descopeTenantId) return null;
	const key = { descopeUserId, ...input };
	const grant = await getMcpConsentGrant(db, key);
	if (!grant || !grant.selectedTenantIds.includes(organization.descopeTenantId))
		return null;
	await revokeMcpConsentGrant(db, key);
	forgetHumanMcpProviderFacts({
		descopeUserId,
		mcpServerId: input.mcpServerId,
		clientId: input.clientId,
	});
	await releaseUnusedProviderConsent(db, env, {
		descopeUserId,
		appId: grant.appId,
	});
	return input.revision;
}
