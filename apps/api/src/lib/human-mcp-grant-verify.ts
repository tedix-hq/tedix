import { tracing } from "@tedix/worker-kit/tracing";
import type {
	VerifyHumanMcpGrantInput,
	VerifySignedHumanMcpGrantInput,
} from "@tedix/api-contract/schemas/mcp-grant";
import { searchDescopeMcpServerClients } from "@tedix/auth/aih-client";
import { getManagementClient } from "@tedix/auth/client";
import type { DbClient } from "@tedix/db/client";
import { getMembershipsByDescopeTenants } from "@tedix/db/queries/member-reads";
import { getOrganizationAggregatorGateways } from "@tedix/db/queries/member-memberships";
import {
	type getMcpConsentResource,
	listMcpConsentGrants,
	getMcpConsentGrant,
	getMcpConsentVerificationState,
	finalizeMcpConsentGrant,
} from "@tedix/db/queries/mcp-consent";
import {
	getMcpConsentPending,
	promoteMcpConsentPending,
} from "@tedix/db/queries/mcp-consent-pending";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
	withTransientD1ReadRetry,
} from "@tedix/db/utils/d1-retry";
import {
	evaluateInboundClientPolicy,
	parseStoredInboundClientPolicy,
	recordInboundClientVerdict,
} from "./mcp-inbound-client-policy";
import { releaseUnusedProviderConsent } from "./human-mcp-consent";
import {
	providerFactsCache,
	readGrantState,
	registeredResourceScopes,
	sameCanonicalSet,
	type HumanMcpGrantDecision,
	type ProviderGrantFacts,
	type SelectedMcpOrganization,
} from "./mcp-grant";

function deny(
	reason: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"],
): HumanMcpGrantDecision {
	return { allowed: false, reason, organizations: [] };
}

/** Shared by all parallel provider reads, including their retry delays. */
const PROVIDER_BUDGET_MS = 2_000;
/**
 * Each provider read ran once, until the deadline, so one stalled request cost
 * the whole check: 1.3% of grant checks answered `provider_timeout` at exactly
 * two seconds while the median read takes 130 ms (p95 330 ms). Send another
 * copy of a read still outstanding after 700 ms; every copy may answer until
 * the deadline (see `descopeFetch`). The reads have no side effects.
 */
const PROVIDER_ATTEMPT = { timeoutMs: 700, minAttemptMs: 500 } as const;
const GRANT_FINALIZE_BUDGET_MS = 1_250;

type GrantSnapshot = NonNullable<
	Awaited<ReturnType<typeof getMcpConsentVerificationState>>
>;

/**
 * How long a snapshot that allowed a grant may stand in for a primary read
 * that cannot answer. A stalled D1 minute used to refuse every Connect call.
 */
export const LAST_GRANT_SNAPSHOT_MAX_AGE_MS = 5 * 60_000;
const LAST_GRANT_SNAPSHOT_MAX_ENTRIES = 1_000;
const lastGrantSnapshots = new Map<
	string,
	{ snapshot: GrantSnapshot; narrowed: boolean; at: number }
>();

function grantSnapshotKey(input: VerifySignedHumanMcpGrantInput) {
	return JSON.stringify([
		input.descopeUserId,
		input.mcpServerId,
		input.clientId,
		input.consentRevision,
		input.selectedTenantIds,
		input.targetOrganization ?? null,
	]);
}

function recallGrantSnapshot(key: string) {
	const entry = lastGrantSnapshots.get(key);
	if (!entry) return undefined;
	if (Date.now() - entry.at > LAST_GRANT_SNAPSHOT_MAX_AGE_MS) {
		lastGrantSnapshots.delete(key);
		return undefined;
	}
	return entry;
}

function rememberGrantSnapshot(
	key: string,
	snapshot: GrantSnapshot,
	narrowed: boolean,
) {
	lastGrantSnapshots.delete(key);
	lastGrantSnapshots.set(key, { snapshot, narrowed, at: Date.now() });
	if (lastGrantSnapshots.size > LAST_GRANT_SNAPSHOT_MAX_ENTRIES)
		lastGrantSnapshots.delete(lastGrantSnapshots.keys().next().value!);
}

/** Test seam: isolates keep snapshots across requests, test files do not. */
export function clearLastGrantSnapshots() {
	lastGrantSnapshots.clear();
}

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
		lastKnown: false,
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
			options.defer,
			options.replicaDb,
			route,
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
		console.log(
			JSON.stringify({
				_tr: "mcp_grant_timing",
				total_ms: Date.now() - started,
				...stages,
				d1: route.lastKnown
					? "last_known"
					: route.replica
						? "replica"
						: "primary",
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
	defer: ((promise: Promise<unknown>) => void) | undefined,
	replicaDb: (() => DbClient) | undefined,
	route: {
		replica: boolean;
		lastKnown: boolean;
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
	// Only a read D1 could not answer (timeout or transient overload) may be
	// replaced by the last known snapshot; any other failure stays a refusal.
	let unanswerableOnly = true;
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
			).catch((error: unknown) => {
				if (
					!(error instanceof D1ReadTimeoutError) &&
					!isTransientD1ReadError(error)
				)
					unanswerableOnly = false;
				return undefined;
			});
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
	const snapshotKey = grantSnapshotKey(input);
	let ledger = await readLedger(db, "snapshot");
	const fresh = ledger !== undefined;
	if (fresh) lastGrantSnapshots.delete(snapshotKey);
	if (ledger === undefined && replicaDb) {
		const replica = replicaDb();
		ledger = await readLedger(replica, "snapshot_replica");
		if (ledger !== undefined) {
			db = replica;
			route.replica = true;
			mark("replica");
		}
	}
	if (ledger === undefined && unanswerableOnly) {
		// This isolate allowed this exact grant from the primary within the
		// last few minutes. Serve that snapshot rather than refuse while D1
		// stalls; the provider is still asked and the final grant check still
		// runs, and a refusal from it stays "unavailable" (see above).
		const last = recallGrantSnapshot(snapshotKey);
		if (last) {
			ledger = { ...last.snapshot, touchDue: false };
			narrowed = last.narrowed;
			route.lastKnown = true;
			mark("last_known");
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

	// Platform administration never relies on a kept role or tenant list:
	// removing the provider role must end it on the next request. It reuses
	// the other kept facts and reads only the user again.
	const platformScope = effectiveScopes.includes("platform:admin");
	const factsKey = providerFactsKey(input, resource);
	let facts = providerFactsCache.get(factsKey);
	if (facts && platformScope) {
		const deadline = Date.now() + PROVIDER_BUDGET_MS;
		const user = await loadProviderUser(env, input.descopeUserId, deadline);
		mark("provider_user");
		if ("denied" in user)
			return deny(Date.now() >= deadline ? "provider_timeout" : user.denied);
		facts = { ...facts, ...user.facts };
	} else if (facts) {
		mark("provider_cache");
	} else {
		const deadline = Date.now() + PROVIDER_BUDGET_MS;
		const loaded = await loadProviderFacts(
			db,
			env,
			effectiveInput,
			resource,
			mark,
			deadline,
			ledger.resourceOwner,
		);
		if ("denied" in loaded) {
			if (loaded.denied === "provider_unavailable" && Date.now() >= deadline)
				return deny("provider_timeout");
			return deny(loaded.denied);
		}
		facts = loaded.facts;
		if (facts.consentScopes) providerFactsCache.set(factsKey, facts);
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

	const decision = await judgeLedger(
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
	if (fresh && decision.allowed)
		rememberGrantSnapshot(snapshotKey, ledger, narrowed);
	return decision;
}

type ProviderFactsResult =
	| { facts: ProviderGrantFacts }
	| { denied: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"] };

type ProviderUserFacts = Pick<
	ProviderGrantFacts,
	"liveTenants" | "platformAdmin"
>;

function providerUserFacts(user: {
	roleNames?: string[];
	userTenants?: Array<{ tenantId: string }>;
}): ProviderUserFacts {
	return {
		liveTenants: new Set(
			(user.userTenants ?? []).map((tenant) => tenant.tenantId),
		),
		platformAdmin: user.roleNames?.includes("platform-admin") === true,
	};
}

/** The user's live role and tenants alone, for a request that may not reuse them. */
async function loadProviderUser(
	env: CloudflareEnv,
	descopeUserId: string,
	deadline: number,
): Promise<{ facts: ProviderUserFacts } | { denied: "provider_unavailable" }> {
	try {
		const user = await getManagementClient(
			{
				DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY,
				DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
			},
			{ deadline },
		).management.user.loadByUserId(descopeUserId);
		if (!user.ok || !user.data) return { denied: "provider_unavailable" };
		return { facts: providerUserFacts(user.data) };
	} catch {
		return { denied: "provider_unavailable" };
	}
}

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
			{ deadline, idempotent: true, ...PROVIDER_ATTEMPT },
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
									PROVIDER_ATTEMPT,
								),
							),
							measure("client", () =>
								searchDescopeMcpServerClients(
									env,
									{
										mcpServerId: input.mcpServerId,
										clientId: input.clientId,
									},
									{ deadline, ...PROVIDER_ATTEMPT },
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
		const failed = (
			[
				["registered_scopes", scopeResult],
				["client", clientResult],
				["user", userResult],
				["consent", consentResult],
			] as const
		)
			.filter(([, result]) => result.status === "rejected")
			.map(([phase]) => phase);
		// Fixed phase names only, so the next stalled read names its endpoint.
		if (failed.length > 0)
			console.warn(
				JSON.stringify({
					_tr: "mcp_grant_provider_failed",
					phases: failed,
					past_deadline: Date.now() >= deadline,
				}),
			);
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
				...providerUserFacts(user.data),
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
		const touchDue = ledger.touchDue && !pending && !fromReplica;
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
						active && !pending && !fromReplica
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
