import type { VerifySignedHumanMcpGrantInput } from "@tedix/api-contract/schemas/mcp-grant";
import type { DbClient } from "@tedix/db/client";
import { getMcpConsentVerificationState } from "@tedix/db/queries/mcp-consent/verification";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
} from "@tedix/db/utils/d1-retry";
import {
	grantSnapshotKey,
	lastGrantSnapshots,
	providerFactsKey,
	recallGrantSnapshot,
	rememberGrantSnapshot,
	type GrantSnapshot,
} from "./grant-snapshot-cache";
import {
	PROVIDER_BUDGET_MS,
	loadProviderFacts,
	loadProviderUser,
	startProviderReads,
} from "./provider-user-facts";
import {
	providerFactsCache,
	readGrantState,
	sameCanonicalSet,
	type HumanMcpGrantDecision,
} from "./mcp-grant";

// Leave room in the gateway's pre-tool budget for the provider and final
// grant checks when this API isolate already has an exact verified snapshot.
const WARM_GRANT_SNAPSHOT_BUDGET_MS = 750;

function consentScopeCeiling(
	input: VerifySignedHumanMcpGrantInput,
	{ current, pending }: GrantSnapshot,
) {
	if (!input.supportsConsentScopeCeiling) return null;
	const approval = [current, pending].find(
		(grant) =>
			grant?.revision === input.consentRevision &&
			sameCanonicalSet(grant.selectedTenantIds, input.selectedTenantIds),
	);
	return approval ? [...approval.approvedScopes] : null;
}

// Content-free stage timing: fixed names, durations and counts only.
export function startGrantVerificationTiming() {
	const started = Date.now();
	const stages: Record<string, number> = {};
	let last = started;
	const mark = (stage: string) => {
		const now = Date.now();
		stages[`${stage}_ms`] = now - last;
		last = now;
	};
	const route = {
		replica: false,
		lastKnown: false,
		snapshotCache: "cold",
		snapshotReads: 0,
		membershipsLoaded: 0,
		broadFallback: false,
	};
	const logTiming = (
		inherited: boolean,
		organizations: number,
		explicitTarget: boolean,
		decision: HumanMcpGrantDecision | undefined,
	) => {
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
				organizations,
				explicit_target: explicitTarget,
				snapshot_reads: route.snapshotReads,
				snapshot_cache: route.snapshotCache,
				memberships_loaded: route.membershipsLoaded,
				broad_fallback: route.broadFallback,
				outcome: decision?.allowed ? "allowed" : (decision?.reason ?? "error"),
			}),
		);
	};
	return { mark, route, logTiming };
}

export async function verifyHumanMcpGrantStages(
	db: DbClient,
	env: CloudflareEnv,
	input: VerifySignedHumanMcpGrantInput,
	mark: (stage: string) => void,
	defer: ((promise: Promise<unknown>) => void) | undefined,
	replicaDb: (() => DbClient) | undefined,
	route: ReturnType<typeof startGrantVerificationTiming>["route"],
	{
		deny,
		judgeLedger,
	}: {
		deny: (
			reason: Extract<HumanMcpGrantDecision, { allowed: false }>["reason"],
		) => HumanMcpGrantDecision;
		judgeLedger: (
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
		) => Promise<HumanMcpGrantDecision>;
	},
	liveResourceUrl?: string,
): Promise<HumanMcpGrantDecision> {
	const requireLiveFacts = liveResourceUrl !== undefined;
	if (!env.DESCOPE_MANAGEMENT_KEY) return deny("provider_unavailable");
	// An explicit routing target loads memberships for that organization only.
	// No match (or an ambiguous one) reads the whole selection once more, so
	// every refusal stays what it was.
	let narrowed = input.targetOrganization !== undefined;
	// Only a read D1 could not answer (timeout or transient overload) may be
	// replaced by the last known snapshot; any other failure stays a refusal.
	let unanswerableOnly = true;
	const readLedger = async (from: DbClient, label: string) => {
		const read = async (
			targetOrganization: string | undefined,
			stage: string,
		) => {
			route.snapshotReads++;
			const state = await readGrantState(
				label,
				() =>
					getMcpConsentVerificationState(from, {
						descopeUserId: input.descopeUserId,
						mcpServerId: input.mcpServerId,
						clientId: input.clientId,
						revision: input.consentRevision,
						selectedTenantIds: input.selectedTenantIds,
						...(targetOrganization === undefined ? {} : { targetOrganization }),
					}),
				snapshotBudgetMs,
			).catch((error: unknown) => {
				if (
					!(error instanceof D1ReadTimeoutError) &&
					!isTransientD1ReadError(error)
				)
					unanswerableOnly = false;
				return undefined;
			});
			mark(stage);
			route.membershipsLoaded += state?.memberships.length ?? 0;
			return state;
		};
		const state = await read(input.targetOrganization, label);
		if (state && narrowed && state.memberships.length !== 1) {
			narrowed = false;
			route.broadFallback = true;
			return read(undefined, `${label}_multi_org_fallback`);
		}
		return state;
	};
	// The primary answers first, so a revoke is seen on the next request.
	// When the primary cannot answer at all, a replica (well under a second
	// behind) keeps existing installations working instead of refusing every
	// call. Only an allow can come from it, and it never writes: see
	// `verifyHumanMcpGrant` and `judgeLedger`.
	const snapshotKey = grantSnapshotKey(input);
	const hadSnapshot = lastGrantSnapshots.has(snapshotKey);
	const warmSnapshot = requireLiveFacts
		? undefined
		: recallGrantSnapshot(snapshotKey);
	route.snapshotCache = warmSnapshot
		? "recent"
		: hadSnapshot
			? "expired"
			: "cold";
	// D1 retains its replica fallback. Postgres can run the final check on
	// another connection if the snapshot statement is still in flight.
	const snapshotBudgetMs =
		warmSnapshot && !replicaDb ? WARM_GRANT_SNAPSHOT_BUDGET_MS : undefined;
	const startProviderUserRead = () => {
		const started = Date.now();
		const deadline = started + PROVIDER_BUDGET_MS;
		return {
			started,
			deadline,
			result: loadProviderUser(env, input.descopeUserId, deadline),
		};
	};
	// A recently verified platform grant will need the user's live role and
	// tenants. Start that read alongside the bounded snapshot read. The
	// selected ledger and current cache still decide whether to use its result.
	const providerUserRead =
		snapshotBudgetMs &&
		warmSnapshot &&
		input.tokenScopes.includes("platform:admin") &&
		(consentScopeCeiling(input, warmSnapshot.snapshot)?.includes(
			"platform:admin",
		) ??
			true) &&
		providerFactsCache.get(
			providerFactsKey(input, warmSnapshot.snapshot.resource),
		)
			? startProviderUserRead()
			: undefined;
	// With no recent snapshot this isolate has no kept provider facts either,
	// so the provider will be asked: ask now, while the ledger is read.
	const providerReads = warmSnapshot
		? undefined
		: startProviderReads(env, input);
	let ledger = await readLedger(db, "snapshot");
	const fresh = ledger !== undefined;
	if (fresh) lastGrantSnapshots.delete(snapshotKey);
	if (ledger === undefined && replicaDb && !requireLiveFacts) {
		const replica = replicaDb();
		ledger = await readLedger(replica, "snapshot_replica");
		if (ledger !== undefined) {
			db = replica;
			route.replica = true;
			mark("replica");
		}
	}
	if (ledger === undefined && unanswerableOnly && !requireLiveFacts) {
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
	if (requireLiveFacts && ledger.resourceOwner.resourceUrl !== liveResourceUrl)
		return deny("selection_mismatch");
	if (
		resource.metadata?.mcpConfig?.descopeResourceId !== input.mcpServerId ||
		(resource.metadata?.mcpConfig?.multiOrgConsent !== true &&
			(input.selectedTenantIds.length !== 1 ||
				input.selectedTenantIds[0] !== resource.descopeTenantId))
	)
		return deny("membership_missing");
	mark("resource");

	const ceiling = consentScopeCeiling(input, ledger);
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
	let facts = requireLiveFacts ? undefined : providerFactsCache.get(factsKey);
	if (facts && platformScope) {
		const { started, deadline, result } =
			providerUserRead ??
			(providerReads
				? {
						started: providerReads.deadline - PROVIDER_BUDGET_MS,
						deadline: providerReads.deadline,
						result: loadProviderUser(
							env,
							input.descopeUserId,
							providerReads.deadline,
							providerReads.user,
						),
					}
				: startProviderUserRead());
		const user = await result;
		mark("provider_user");
		if ("denied" in user) {
			console.warn(
				JSON.stringify({
					_tr: "mcp_grant_provider_failed",
					phases: ["user"],
					phase_ms: { user: Date.now() - started },
					past_deadline: Date.now() >= deadline,
					budget_ms: PROVIDER_BUDGET_MS,
				}),
			);
			return deny(Date.now() >= deadline ? "provider_timeout" : user.denied);
		}
		facts = { ...facts, ...user.facts };
	} else if (facts) {
		mark("provider_cache");
	} else {
		const reads = providerReads ?? startProviderReads(env, input);
		const deadline = reads.deadline;
		const loaded = await loadProviderFacts(
			db,
			env,
			effectiveInput,
			resource,
			mark,
			reads,
			ledger.resourceOwner,
		);
		if ("denied" in loaded) {
			// When the provider gives no answer at all, the last complete answer
			// it gave for this exact consent (bounded age, never for platform
			// administration) stands in rather than refusing every call while it
			// stalls. Tedix revoke paths forget it; the ledger is still judged.
			const last =
				loaded.unreachable && !platformScope && !requireLiveFacts
					? providerFactsCache.lastVerified(factsKey)
					: null;
			const failure = loaded.failure;
			// Fixed phase names and durations only: no identity or grant data.
			const detail = {
				phases: failure?.phases ?? [],
				phase_ms: failure?.phaseMs ?? {},
				past_deadline: Date.now() >= deadline,
				budget_ms: PROVIDER_BUDGET_MS,
			};
			if (!last) {
				if (failure)
					console.warn(
						JSON.stringify({ _tr: "mcp_grant_provider_failed", ...detail }),
					);
				if (loaded.denied === "provider_unavailable" && Date.now() >= deadline)
					return deny("provider_timeout");
				return deny(loaded.denied);
			}
			console.warn(
				JSON.stringify({
					_tr: "mcp_grant_provider_last_verified",
					...detail,
					age_ms: last.ageMs,
				}),
			);
			facts = last.value;
			mark("provider_last_verified");
		} else {
			facts = loaded.facts;
			if (facts.consentScopes) providerFactsCache.set(factsKey, facts);
		}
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
		ledger,
		appId,
		liveTenants,
		consentScopes !== null,
		effectiveScopes,
		ceiling,
		mark,
		defer,
		route.replica || route.lastKnown,
		narrowed,
	);
	if (fresh && decision.allowed)
		rememberGrantSnapshot(snapshotKey, ledger, narrowed);
	return decision;
}
