import type { ExternalAgentSessionExchangeOutput } from "@tedix/api-contract/contracts/external-agent-identity";
import {
	readWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";
import type { FetchLike, GatewayClientFactory } from "./external-agent-gateway";
import {
	cacheExchangedCredential,
	CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
	type ExchangePhases,
	exchangeStoredSession,
	newExchangePhases,
	resolveExplicitAgentSession,
	RUNNER_CREDENTIAL_EXCHANGE_MS,
	type SessionExchangeOptions,
} from "./external-agent-session-exchange";
import {
	laneAgentStoreActive,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";
import {
	discardExternalAgentCredential,
	externalAgentProfileSlot,
	markLaneRenewalAttempt,
	principalServesSession,
	profileNamesOrganization,
	readExternalAgentCredential,
	readExternalAgentCredentialEntry,
	readExternalAgentCredentialUsableUntil,
	readExternalAgentProfile,
	readLaneRenewalAttemptAt,
	storedSessionByKey,
	withExternalAgentCredentialLock,
	writeExternalAgentCredential,
	writeExternalAgentProfile,
} from "./external-agent-profile-slots";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	isMultiOrganizationMcpUrl,
	isTedixHostedMcpUrl,
} from "./oauth-scope-selection";
import {
	cliTargetError,
	selectedCliOrganizations,
} from "./organization-target";
import type { AuthResolution } from "./shared";

/** Select only a name that both identifies the agent and the Connect login selected. */
export function externalAgentContextOrganization(
	profile: Pick<
		StoredExternalAgentProfile,
		"organizationId" | "organizationAliases"
	>,
	credential: WorkspaceCredential | null,
): string | undefined {
	if (!credential?.mcpUrl || !isMultiOrganizationMcpUrl(credential.mcpUrl))
		return undefined;
	const matches = selectedCliOrganizations(
		credential.oauthTokens?.access_token,
	).filter((id) => profileNamesOrganization(profile, id));
	return matches.length === 1 ? matches[0] : undefined;
}

function findStoredSession(
	profile: StoredExternalAgentProfile,
	resolvedSessionKey: string,
): StoredExternalAgentSession | undefined {
	const exact = storedSessionByKey(profile, resolvedSessionKey);
	if (exact) return exact;
	const explicit = process.env.TEDIX_AGENT_SESSION?.trim();
	if (!explicit || explicit.includes(":")) return undefined;
	const matches = Object.values(profile.sessions).filter(
		(session) => session.externalSessionKey.split(":").at(-1) === explicit,
	);
	if (matches.length > 1) {
		throw new Error(
			`Agent-Session "${explicit}" is ambiguous across stored harnesses. Set TEDIX_AGENT_SESSION to the full <harness>:<id> key.`,
		);
	}
	return matches[0];
}

/**
 * The profile slot holding this session, else the slot its harness would use.
 * A bare TEDIX_AGENT_SESSION id resolves under the detected harness, so it may
 * name a session stored in the shared slot rather than its harness slot.
 */
export function sessionProfile(
	workspace: string,
	sessionKey: string | undefined,
	organization?: string,
	principalKey?: string,
): {
	slot: string;
	profile: StoredExternalAgentProfile | null;
	session?: StoredExternalAgentSession;
} {
	const slot = externalAgentProfileSlot(workspace, sessionKey, {
		organization,
		principalKey,
	});
	if (sessionKey)
		for (const candidate of new Set([slot, workspace])) {
			const profile = readExternalAgentProfile(candidate);
			const session = profile && findStoredSession(profile, sessionKey);
			if (
				session &&
				principalServesSession(profile.key, session.externalSessionKey)
			)
				return { slot: candidate, profile, session };
		}
	return { slot, profile: readExternalAgentProfile(slot) };
}

export function currentSessionContext(
	workspace: string,
	sessionKey?: string,
	organization?: string,
	principalKey?: string,
): {
	slot: string;
	profile: StoredExternalAgentProfile;
	session: StoredExternalAgentSession;
} {
	const current = resolveExplicitAgentSession(sessionKey);
	const { slot, profile, session } = sessionProfile(
		workspace,
		current.session,
		organization,
		principalKey,
	);
	if (!profile) throw new Error("No external-agent profile is configured.");
	if (!session || (sessionKey && session.externalSessionKey !== sessionKey)) {
		throw new Error(`Agent-Session "${current.session}" has not been started.`);
	}
	return { slot, profile, session };
}

export async function resolveExternalAgentAuth(options: {
	workspace: string;
	organization?: string;
	selector: string;
	/** Full admitted Agent-Session key for callers that host multiple sessions. */
	sessionKey?: string;
	fetch?: FetchLike;
	/** Overall credential-exchange deadline, including retries and response body. */
	sessionExchangeTimeoutMs?: number;
	/** See SessionExchangeOptions.reuseValidCredentialForMs. */
	reuseValidCredentialForMs?: number;
	/** See SessionExchangeOptions.lateIssuanceMs. */
	lateIssuanceMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
	createClient?: GatewayClientFactory;
	/**
	 * An explicit Tedix MCP resource other than the profile's, such as Connect.
	 * Each credential is exchanged for one bound to this audience.
	 */
	targetUrl?: string;
}): Promise<AuthResolution> {
	let pending: Promise<Record<string, string>> | undefined;
	const credentialProvider = () =>
		(pending ??= resolveExternalAgentCredential(options).finally(() => {
			pending = undefined;
		}));
	const { slot, profile, stored: session } = selectedSessionContext(options);
	const credential = await issueSessionCredential(
		slot,
		profile,
		session,
		options,
	);
	const target = credentialAudienceTarget(profile, options.targetUrl);
	return {
		headers: {
			Authorization: `Bearer ${
				target
					? await exchangeCredentialAudience(
							credential.accessToken,
							target,
							options.fetch,
						)
					: credential.accessToken
			}`,
		},
		credentialProvider,
		discardCredential: () =>
			discardExternalAgentCredential(
				slot,
				undefined,
				session.externalSessionKey,
			),
		mcpUrl: target ?? profile.mcpUrl,
		organization: externalAgentContextOrganization(
			profile,
			readWorkspaceCredentials(options.workspace),
		),
		source: `external-agent:${profile.key}:${session.id}`,
	};
}

function selectedSessionContext(
	options: Parameters<typeof resolveExternalAgentAuth>[0],
) {
	const selector = options.selector.trim();
	const principalKey = /^(1|true)$/i.test(selector) ? undefined : selector;
	const {
		slot,
		profile,
		session: stored,
	} = currentSessionContext(
		options.workspace,
		options.sessionKey,
		options.organization,
		principalKey,
	);
	if (
		options.organization &&
		!profileNamesOrganization(profile, options.organization)
	) {
		throw cliTargetError(
			`This external-agent profile belongs to organization ${profile.organizationId}. Use --organization ${profile.organizationId} to select it.`,
		);
	}
	if (principalKey !== undefined && principalKey !== profile.key) {
		throw new Error(
			`TEDIX_EXTERNAL_AGENT selects "${selector}", but this workspace is bound to "${profile.key}".`,
		);
	}
	return { slot, profile, stored };
}

/** Diagnostics may use this session's current credential, never exchange it. */
export function readCachedAgentAuth(
	options: Parameters<typeof resolveExternalAgentAuth>[0],
) {
	const { slot, profile, stored } = selectedSessionContext(options);
	return {
		url: profile.mcpUrl,
		identity: profile.key,
		organization: profile.organizationId,
		token: readExternalAgentCredential(slot, profile, stored),
	};
}

async function resolveExternalAgentCredential(
	options: Parameters<typeof resolveExternalAgentAuth>[0],
): Promise<Record<string, string>> {
	const { slot, profile, stored } = selectedSessionContext(options);
	const credential = await issueSessionCredential(
		slot,
		profile,
		stored,
		options,
	);
	const target = credentialAudienceTarget(profile, options.targetUrl);
	return {
		Authorization: `Bearer ${
			target
				? await exchangeCredentialAudience(
						credential.accessToken,
						target,
						options.fetch,
					)
				: credential.accessToken
		}`,
	};
}

/** The explicit Tedix MCP resource to bind credentials to, if not the profile's. */
function credentialAudienceTarget(
	profile: StoredExternalAgentProfile,
	targetUrl: string | undefined,
): string | undefined {
	if (
		!targetUrl ||
		targetUrl === profile.mcpUrl ||
		!isTedixHostedMcpUrl(targetUrl) ||
		new URL(targetUrl).pathname !== "/mcp"
	)
		return undefined;
	return targetUrl;
}

/**
 * Exchange a session credential for one bound to another Tedix MCP resource.
 * The new credential keeps this session's identity, never widens its scopes
 * and expires no later than the credential it came from.
 */
async function exchangeCredentialAudience(
	accessToken: string,
	mcpServerUrl: string,
	fetcher: FetchLike = fetch,
): Promise<string> {
	const response = await fetcher(
		new URL("/external-agents/credential", mcpServerUrl),
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ mcpServerUrl }),
			signal: AbortSignal.timeout(30_000),
		},
	);
	const payload: unknown = await response.json().catch(() => undefined);
	if (
		!response.ok ||
		!isRecord(payload) ||
		typeof payload.accessToken !== "string" ||
		payload.mcpServerUrl !== mcpServerUrl
	) {
		const reason =
			isRecord(payload) && typeof payload.error === "string"
				? `: ${payload.error}`
				: "";
		throw new Error(
			`Could not get an external-agent credential for ${mcpServerUrl} (${response.status})${reason}.`,
		);
	}
	return payload.accessToken;
}

/** Reuse the cached session credential when it outlives `minimumMs`, else exchange. */
async function issueSessionCredential(
	slot: string,
	profile: StoredExternalAgentProfile,
	stored: StoredExternalAgentSession,
	options: SessionExchangeOptions,
	minimumMs = 0,
): Promise<{ accessToken: string; expiresAt?: number; validUntil?: number }> {
	const cached = readExternalAgentCredentialEntry(slot, profile, stored);
	if (cached && cached.expiresAt - Date.now() > minimumMs) return cached;
	// Heartbeats must not queue behind the dispatcher's renewal, which may be
	// waiting out an exchange rate-limit window for this same session.
	if (
		cached?.validUntil !== undefined &&
		options.reuseValidCredentialForMs !== undefined &&
		cached.validUntil - Date.now() > options.reuseValidCredentialForMs
	)
		return cached;
	if (laneAgentStoreActive()) throw laneCredentialError(slot, profile, stored);
	const timeoutMs = options.sessionExchangeTimeoutMs ?? 30_000;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
		throw new Error(
			"Session exchange timeout must be a positive finite duration",
		);
	const calledAt = Date.now();
	const deadline = calledAt + timeoutMs;
	const phases = newExchangePhases();
	let exchangeStartedAt: number | undefined;
	const fresh = () => {
		const entry = readExternalAgentCredentialEntry(slot, profile, stored);
		return entry && entry.expiresAt - Date.now() > minimumMs
			? entry
			: undefined;
	};
	try {
		return await withExternalAgentCredentialLock(
			slot,
			profile,
			stored,
			deadline,
			async (hold) => {
				// A process ahead of us may have populated the shared cache while we waited.
				const refreshed = fresh();
				if (refreshed) return refreshed;
				const startedAt = Date.now();
				exchangeStartedAt = startedAt;
				const remainingMs = deadline - startedAt;
				if (remainingMs <= 0) {
					throw new Error(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE);
				}
				// The lifetime starts once the last request is sent; time queued for
				// the principal's exchange slot before it would only shorten it.
				const cache = (exchange: ExternalAgentSessionExchangeOutput) =>
					cacheExchangedCredential(
						slot,
						profile,
						stored,
						exchange,
						phases.lastSentAt ?? startedAt,
					);
				const exchange = await exchangeStoredSession(
					slot,
					profile,
					stored,
					{ ...options, sessionExchangeTimeoutMs: remainingMs, phases },
					// The next caller, often already waiting, adopts the late result.
					(pending) =>
						hold(
							pending.then(cache).then(
								() =>
									logExchange("late", stored, startedAt, {
										...phases,
										outcome: "adopted",
									}),
								(error: unknown) =>
									logExchange("late", stored, startedAt, {
										...phases,
										outcome: "failed",
										reason: errorText(error),
									}),
							),
						),
				);
				return cache(exchange);
			},
			// A short call at its deadline uses a credential the gateway still honors.
			() =>
				fresh() ??
				(options.reuseValidCredentialForMs !== undefined &&
				Date.now() >= deadline
					? readExternalAgentCredentialEntry(slot, profile, stored)
					: undefined),
		);
	} catch (error) {
		// Say where a timed-out caller spent its time: waiting for this session's
		// lock, minting the identity token, queued for the principal's exchange
		// slot, or in the request itself.
		if (
			error instanceof Error &&
			(error.message === CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE ||
				error.message.startsWith("Timed out waiting for this session's"))
		)
			logExchange("timeout", stored, calledAt, {
				lockWaitMs: (exchangeStartedAt ?? Date.now()) - calledAt,
				...phases,
			});
		throw error;
	}
}

/**
 * The dispatcher renews a live lane's credential minutes before it lapses
 * and keeps retrying a failed renewal, recording each try in the lane store.
 * Slow exchanges can hold a live lane's credential lapsed for many minutes.
 * Only a lane both unrenewed and untried for longer belongs to a run the
 * dispatcher stopped, for example after its Attempt's lease expired while
 * the agent's command kept running.
 */
const LANE_CREDENTIAL_ABANDONED_MS = 5 * 60_000;

function laneCredentialError(
	slot: string,
	profile: StoredExternalAgentProfile,
	stored: StoredExternalAgentSession,
): Error {
	const usableUntil = readExternalAgentCredentialUsableUntil(
		slot,
		profile,
		stored,
	);
	const lapsedMs = usableUntil === undefined ? 0 : Date.now() - usableUntil;
	const triedAt = readLaneRenewalAttemptAt();
	const renewing =
		triedAt !== undefined &&
		Date.now() - triedAt <= LANE_CREDENTIAL_ABANDONED_MS;
	if (lapsedMs > LANE_CREDENTIAL_ABANDONED_MS && !renewing)
		return new Error(
			`[tedix] This lane's run has ended: its Tedix credential has not been renewed for ${Math.round(lapsedMs / 60_000)} min. Stop retrying with this lane's store.`,
		);
	return new Error(
		"[tedix] This lane's Tedix credential expired. The dispatcher renews it before expiry. Retry shortly, and report a stalled dispatcher if it stays expired.",
	);
}

/**
 * One dispatcher log line per timed-out exchange, and one when an exchange
 * settles after its waiter timed out, each with the elapsed phases.
 */
function logExchange(
	kind: "timeout" | "late",
	session: StoredExternalAgentSession,
	startedAt: number,
	fields: ExchangePhases & Record<string, unknown>,
) {
	try {
		process.stderr.write(
			`${JSON.stringify({
				at: new Date().toISOString(),
				event: `credential-exchange-${kind}`,
				session: session.externalSessionKey,
				waitedMs: Date.now() - startedAt,
				...fields,
			})}\n`,
		);
	} catch {}
}

function errorText(error: unknown): string {
	return String(error instanceof Error ? error.message : error).slice(0, 300);
}

/**
 * Write a lane-only store holding one session and its short-lived credential.
 * Enrollment secrets (the M2M client) stay in the host store, which the
 * sandbox denies; the lane cannot exchange and relies on this renewal.
 */
export async function writeLaneExternalAgentCredential(options: {
	workspace: string;
	organization?: string;
	sessionKey: string;
	principalKey?: string;
	storeDir: string;
	fetch?: FetchLike;
}): Promise<{ principalKey: string; expiresAt: number; usableUntil: number }> {
	const { slot, profile, session } = sessionProfile(
		options.workspace,
		options.sessionKey,
		options.organization,
		options.principalKey,
	);
	if (!profile || session?.externalSessionKey !== options.sessionKey)
		throw new Error(
			`Agent-Session "${options.sessionKey}" has not been started.`,
		);
	if (options.principalKey && profile.key !== options.principalKey)
		throw new Error(
			`Agent-Session "${options.sessionKey}" is not bound to the admitted principal "${options.principalKey}".`,
		);
	// A renewal may wait out one exchange rate-limit window; the remaining
	// lifetime it requires covers that wait.
	markLaneRenewalAttempt(options.storeDir);
	const credential = await issueSessionCredential(
		slot,
		profile,
		session,
		{
			sessionExchangeTimeoutMs: RUNNER_CREDENTIAL_EXCHANGE_MS,
			lateIssuanceMs: RUNNER_CREDENTIAL_EXCHANGE_MS,
			...options,
		},
		120_000,
	);
	if (!credential.expiresAt)
		throw new Error("The lane credential is not bound to its Agent-Session.");
	const { aihClient: _client, ...shared } = profile;
	const lane: StoredExternalAgentProfile = {
		...shared,
		credentialSource: "proxy",
		sessions: { [session.externalSessionKey]: session },
	};
	const store = { configDir: options.storeDir };
	// An organization-specific host slot may be found via other host profiles.
	// The isolated store has only the selected organization.
	const laneSlot = slot.includes("@") ? options.workspace : slot;
	writeExternalAgentProfile(laneSlot, lane, store);
	// Only the host can exchange. The lane can keep using this token through
	// a missed renewal, leaving a full heartbeat window for its last call.
	const usableUntil =
		credential.validUntil === undefined
			? credential.expiresAt
			: credential.validUntil - 45_000;
	writeExternalAgentCredential(
		laneSlot,
		lane,
		session,
		credential.accessToken,
		usableUntil,
		store,
	);
	return {
		principalKey: profile.key,
		expiresAt: credential.expiresAt,
		usableUntil,
	};
}
