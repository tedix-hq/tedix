import type { ExternalAgentSessionExchangeOutput } from "@tedix/api-contract/contracts/external-agent-identity";
import {
	readWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";
import type { FetchLike, GatewayClientFactory } from "./external-agent-gateway";
import {
	cacheExchangedCredential,
	CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
	exchangeStoredSession,
	resolveExplicitAgentSession,
	RUNNER_CREDENTIAL_EXCHANGE_MS,
	type SessionExchangeOptions,
} from "./external-agent-session-exchange";
import {
	discardExternalAgentCredential,
	externalAgentProfileSlot,
	laneAgentStoreActive,
	principalServesSession,
	profileNamesOrganization,
	readExternalAgentCredential,
	readExternalAgentCredentialEntry,
	readExternalAgentProfile,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
	storedSessionByKey,
	withExternalAgentCredentialLock,
	writeExternalAgentCredential,
	writeExternalAgentProfile,
} from "./external-agent-store";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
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
	return {
		headers: { Authorization: `Bearer ${credential.accessToken}` },
		credentialProvider,
		discardCredential: () =>
			discardExternalAgentCredential(
				slot,
				undefined,
				session.externalSessionKey,
			),
		mcpUrl: profile.mcpUrl,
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
	return { Authorization: `Bearer ${credential.accessToken}` };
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
	if (laneAgentStoreActive())
		throw new Error(
			"[tedix] This lane's Tedix credential expired. The dispatcher renews it before expiry. Retry shortly, and report a stalled dispatcher if it stays expired.",
		);
	const timeoutMs = options.sessionExchangeTimeoutMs ?? 30_000;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
		throw new Error(
			"Session exchange timeout must be a positive finite duration",
		);
	const deadline = Date.now() + timeoutMs;
	const fresh = () => {
		const entry = readExternalAgentCredentialEntry(slot, profile, stored);
		return entry && entry.expiresAt - Date.now() > minimumMs
			? entry
			: undefined;
	};
	return withExternalAgentCredentialLock(
		slot,
		profile,
		stored,
		deadline,
		async (hold) => {
			// A process ahead of us may have populated the shared cache while we waited.
			const refreshed = fresh();
			if (refreshed) return refreshed;
			const exchangeStartedAt = Date.now();
			const remainingMs = deadline - exchangeStartedAt;
			if (remainingMs <= 0) {
				throw new Error(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE);
			}
			const cache = (exchange: ExternalAgentSessionExchangeOutput) =>
				cacheExchangedCredential(
					slot,
					profile,
					stored,
					exchange,
					exchangeStartedAt,
				);
			const exchange = await exchangeStoredSession(
				slot,
				profile,
				stored,
				{ ...options, sessionExchangeTimeoutMs: remainingMs },
				// The next caller, often already waiting, adopts the late result.
				(pending) =>
					hold(
						pending.then(cache).then(
							() => logLateExchange(stored, exchangeStartedAt, "adopted"),
							(error: unknown) =>
								logLateExchange(stored, exchangeStartedAt, "failed", error),
						),
					),
			);
			return cache(exchange);
		},
		// A short call at its deadline uses a credential the gateway still honors.
		() =>
			fresh() ??
			(options.reuseValidCredentialForMs !== undefined && Date.now() >= deadline
				? readExternalAgentCredentialEntry(slot, profile, stored)
				: undefined),
	);
}

/** One dispatcher log line per exchange that settled after its waiter timed out. */
function logLateExchange(
	session: StoredExternalAgentSession,
	exchangeStartedAt: number,
	outcome: "adopted" | "failed",
	error?: unknown,
) {
	try {
		process.stderr.write(
			`${JSON.stringify({
				at: new Date().toISOString(),
				event: "credential-exchange-late",
				session: session.externalSessionKey,
				waitedMs: Date.now() - exchangeStartedAt,
				outcome,
				...(error !== undefined && {
					reason: String(error instanceof Error ? error.message : error).slice(
						0,
						300,
					),
				}),
			})}\n`,
		);
	} catch {}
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
