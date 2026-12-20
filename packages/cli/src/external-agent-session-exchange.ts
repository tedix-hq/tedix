import { setTimeout as sleep } from "node:timers/promises";
import {
	type ExternalAgentSessionExchangeOutput,
	ExternalAgentSessionExchangeOutputSchema,
} from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ExchangeSlotUnavailableError,
	pacedExternalAgentExchange,
} from "./external-agent-exchange-pacing";
import { type FetchLike, mintAihClientToken } from "./external-agent-gateway";
import {
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";
import { removeExternalAgentSession } from "./external-agent-profile-slots";
import { writeExternalAgentCredential } from "./external-agent-credential-cache";
import { withTimeout } from "./shared";
import { resolveAgentSession } from "./work-identity";

export interface ExternalAgentSessionTuple {
	externalSessionKey: string;
	harness: string;
	harnessVersion: string;
	modelProvider: string;
	modelId: string;
	modelVersion: string;
}

type SessionExchangeRejectionCode =
	| "credential_issuance_in_progress"
	| "credential_binding_mismatch"
	| "immutable_session_conflict"
	| "principal_inactive"
	| "principal_not_found"
	| "enrollment_expired"
	| "exchange_rate_limited"
	| "session_backend_unavailable"
	| "session_ended"
	| "workload_assertion_consumed";

export class ExternalAgentSessionExchangeError extends Error {
	constructor(
		readonly code: SessionExchangeRejectionCode | undefined,
		message: string,
	) {
		super(message);
		this.name = "ExternalAgentSessionExchangeError";
	}
}

export interface SessionExchangeOptions {
	fetch?: FetchLike;
	sessionExchangeTimeoutMs?: number;
	/**
	 * A short call may use a cached credential past its renewal point while
	 * the gateway still honors it for this long, instead of exchanging.
	 */
	reuseValidCredentialForMs?: number;
	/** Resume the parked approval without requesting a replacement. */
	resumeEnrollmentOnly?: boolean;
	/**
	 * A long-lived caller lets a timed-out exchange run this much longer, so
	 * an issuance the server still completes is cached instead of discarded.
	 */
	lateIssuanceMs?: number;
	/** Filled in as the exchange runs, so a timeout can say where time went. */
	phases?: ExchangePhases;
}

/** Elapsed milliseconds per exchange phase, summed over retries. */
export interface ExchangePhases {
	mintMs: number;
	queuedMs: number;
	requestMs: number;
	requests: number;
	lastStatus?: number;
	/** When the last request was sent; the issued lifetime starts after it. */
	lastSentAt?: number;
}

export function newExchangePhases(): ExchangePhases {
	return { mintMs: 0, queuedMs: 0, requestMs: 0, requests: 0 };
}

export function resolveExplicitAgentSession(
	explicit?: string,
): NonNullable<ReturnType<typeof resolveAgentSession>> & { derived: false } {
	const detected = resolveAgentSession(explicit);
	if (detected?.ambiguousNative?.length) {
		throw new Error(
			`Ambiguous native Agent-Session: ${detected.ambiguousNative.join(", ")}. Set TEDIX_AGENT_SESSION=<harness>:<id> or use --session to select the current session.`,
		);
	}

	if (!detected || detected.derived) {
		throw new Error(
			"External-agent credit requires an explicit Agent-Session. Set TEDIX_AGENT_SESSION (or a native Codex/Claude/Cursor session id) before `tedix agent start`.",
		);
	}
	return { ...detected, derived: false };
}

export function storedSession(
	exchange: ExternalAgentSessionExchangeOutput,
): StoredExternalAgentSession {
	return {
		id: exchange.session.id,
		externalSessionKey: exchange.session.externalSessionKey,
		harness: exchange.session.harness,
		harnessVersion: exchange.session.harnessVersion,
		modelProvider: exchange.session.modelProvider,
		modelId: exchange.session.modelId,
		modelVersion: exchange.session.modelVersion,
		startedAt: exchange.session.startedAt,
	};
}

export const CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE =
	"External-agent credential exchange timed out. The local session is unchanged; server-side issuance may still finish. Retry shortly with the same session.";

// A runner can wait out a full UTC minute plus jitter and still send the retry.
export const RUNNER_CREDENTIAL_EXCHANGE_MS = 90_000;

export function cacheExchangedCredential(
	slot: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	exchange: ExternalAgentSessionExchangeOutput,
	requestedAt: number,
): { accessToken: string; expiresAt?: number; validUntil?: number } {
	const { accessToken, expiresIn, mcpServerUrl } = exchange.credential;
	if (exchange.session.id !== session.id || mcpServerUrl !== profile.mcpUrl)
		return { accessToken };
	// Bound the lifetime from before the request. The gateway still checks live
	// principal and session authority on every call, so the cache keeps the
	// lifetime the server issued. A shorter local cap made every runner
	// Attempt renew about every two minutes and overran the principal's
	// exchange pacing once a few dozen Attempts ran at once.
	const validUntil = requestedAt + expiresIn * 1000;
	const expiresAt = validUntil - Math.min(60_000, expiresIn * 500);
	writeExternalAgentCredential(slot, profile, session, accessToken, expiresAt, {
		validUntil,
	});
	return { accessToken, expiresAt, validUntil };
}

export async function exchangeSession(
	profile: StoredExternalAgentProfile,
	tuple: ExternalAgentSessionTuple,
	options: SessionExchangeOptions,
	/** Receives the still-running exchange when the caller's wait ends first. */
	adoptLate?: (pending: Promise<ExternalAgentSessionExchangeOutput>) => void,
): Promise<ExternalAgentSessionExchangeOutput> {
	const timeoutMs = options.sessionExchangeTimeoutMs ?? 30_000;
	if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
		throw new Error(
			"Session exchange timeout must be a positive finite duration",
		);
	}
	const controller = new AbortController();
	const lateMs = adoptLate ? Math.max(0, options.lateIssuanceMs ?? 0) : 0;
	const deadline = Date.now() + timeoutMs + lateMs;
	const pending = exchangeSessionRequest(
		profile,
		tuple,
		options,
		controller.signal,
		deadline,
	);
	let adopted = false;
	try {
		return await withTimeout(
			pending,
			timeoutMs,
			CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE,
			() => {
				if (!lateMs || !adoptLate) return;
				adopted = true;
				const timer = setTimeout(() => controller.abort(), lateMs);
				adoptLate(pending.finally(() => clearTimeout(timer)));
			},
		);
	} finally {
		if (!adopted) controller.abort();
	}
}

async function exchangeSessionRequest(
	profile: StoredExternalAgentProfile,
	tuple: ExternalAgentSessionTuple,
	options: SessionExchangeOptions,
	signal: AbortSignal,
	deadline: number,
): Promise<ExternalAgentSessionExchangeOutput> {
	const endpoint = new URL("/external-agents/session", profile.mcpUrl);
	const source = profile.credentialSource ?? "stored";
	const fetcher = options.fetch ?? fetch;
	const phases = options.phases ?? newExchangePhases();
	let authHeaders: Record<string, string>;
	if (source === "stored" && profile.aihClient) {
		// The principal's own M2M client proves who is asking; the exchange
		// answers with the session-bound credential the gateway actually honors.
		const mintStartedAt = Date.now();
		authHeaders = {
			Authorization: `Bearer ${await mintAihClientToken(profile.aihClient, fetcher, signal)}`,
		};
		phases.mintMs += Date.now() - mintStartedAt;
	} else {
		// A lane store holds only its renewed session credential.
		throw new Error(
			"This external-agent profile has no enrollment credential to exchange. Run tedix agent start from the owner terminal.",
		);
	}
	const request: RequestInit = {
		signal,
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			...authHeaders,
		},
		body: JSON.stringify({
			organizationId: profile.organizationId,
			principalId: profile.principalId,
			...tuple,
			metadata: { source: "tedix-cli" },
			scopes: profile.scopes,
			mcpServerUrl: profile.mcpUrl,
			clientName: `tedix-cli ${profile.key} ${tuple.harness}`,
		}),
	};
	let response: Response;
	let payload: unknown;
	let busyRetries = 0;
	let serverRetries = 0;
	let unavailableRetries = 0;
	let rateLimitRetries = 0;
	for (;;) {
		// A network failure is ambiguous and is not retried.
		signal.throwIfAborted();
		const queuedAt = Date.now();
		const attempt = await pacedExternalAgentExchange(
			profile,
			signal,
			async () => {
				const sentAt = Date.now();
				phases.queuedMs += sentAt - queuedAt;
				phases.requests += 1;
				phases.lastSentAt = sentAt;
				const response = await fetcher(endpoint, request);
				const payload: unknown = await response.json().catch(() => undefined);
				phases.requestMs += Date.now() - sentAt;
				phases.lastStatus = response.status;
				// Share a refusal even if this caller lacks time for another attempt.
				const now = Date.now();
				const retryAt =
					response.status === 429 &&
					isRecord(payload) &&
					payload.code === "exchange_rate_limited"
						? now + 60_000 - (now % 60_000) + 250 + Math.random() * 10_000
						: undefined;
				return { result: { response, payload, retryAt }, retryAt };
			},
			deadline,
		).catch((error: unknown) => {
			if (!(error instanceof ExchangeSlotUnavailableError)) throw error;
			phases.queuedMs += Date.now() - queuedAt;
			throw new Error(CREDENTIAL_EXCHANGE_TIMEOUT_MESSAGE, { cause: error });
		});
		({ response, payload } = attempt);
		signal.throwIfAborted();
		if (
			response.status === 409 &&
			isRecord(payload) &&
			payload.code === "credential_issuance_in_progress"
		) {
			// This exact rejection happens before issuance acquires its lock. Keep
			// retrying the identical idempotent session tuple until the existing
			// overall exchange deadline aborts the controller; a fixed retry count
			// failed healthy concurrent clients whenever issuance took >1.75s.
			// Jitter keeps concurrent lanes of one session from retrying in step.
			const busyMs = Math.min(250 * 2 ** busyRetries, 2_000);
			await sleep(busyMs / 2 + Math.random() * (busyMs / 2), undefined, {
				signal,
			});
			busyRetries += 1;
			continue;
		}
		// The backend said it is busy before opening the session: back off with
		// jitter, a bounded number of times, within the exchange deadline.
		if (
			response.status === 503 &&
			isRecord(payload) &&
			payload.code === "session_backend_unavailable" &&
			unavailableRetries < 3
		) {
			const baseMs = 1_000 * 2 ** unavailableRetries;
			unavailableRetries += 1;
			await sleep(baseMs + Math.random() * baseMs, undefined, { signal });
			continue;
		}
		// This refusal comes before issuance. The shared queue waits until the
		// next window before sending the same immutable session again.
		if (
			attempt.retryAt !== undefined &&
			attempt.retryAt + 5_000 < deadline &&
			rateLimitRetries < 2
		) {
			rateLimitRetries += 1;
			continue;
		}
		// Preserve the existing single retry for compensated server failures.
		if (response.status >= 500 && serverRetries < 1) {
			serverRetries += 1;
			await sleep(250 + Math.random() * 500, undefined, { signal });
			continue;
		}
		break;
	}

	if (!response.ok) {
		const code =
			isRecord(payload) &&
			typeof payload.code === "string" &&
			[
				"credential_issuance_in_progress",
				"credential_binding_mismatch",
				"immutable_session_conflict",
				"principal_inactive",
				"principal_not_found",
				"enrollment_expired",
				"exchange_rate_limited",
				"session_backend_unavailable",
				"session_ended",
				"workload_assertion_consumed",
			].includes(payload.code)
				? (payload.code as SessionExchangeRejectionCode)
				: undefined;
		const messages: Partial<Record<SessionExchangeRejectionCode, string>> = {
			principal_inactive:
				"The external-agent principal is inactive. Ask its owner to inspect its status before retrying.",
			principal_not_found:
				"The external-agent principal no longer exists. Run `tedix agent status`; an owner must enroll this machine again before retrying.",
			enrollment_expired:
				"The cloud agent enrollment has expired. Ask its owner for a new enrollment before retrying.",
			credential_binding_mismatch:
				"External-agent credential does not match the registered principal. Run `tedix agent status` and have an owner inspect the principal credential binding before retrying. The local session is unchanged.",
			immutable_session_conflict: [
				`Agent-Session "${tuple.externalSessionKey}" is already registered with a different harness version or model than ${tuple.harness} ${tuple.harnessVersion} / ${tuple.modelProvider} ${tuple.modelId}.`,
				"A session key is immutable: pass the flags it was registered with (see `tedix agent status`), or start a fresh session:",
				`  export TEDIX_AGENT_SESSION="${tuple.harness}:$(uuidgen | tr 'A-Z' 'a-z')"`,
			].join("\n"),
			exchange_rate_limited:
				"The session exchange is rate limited. Retry shortly with the same immutable session.",
			session_backend_unavailable:
				"The session backend is temporarily unavailable. Retry with the same immutable session; server-side issuance may have changed.",
			workload_assertion_consumed:
				"This workload assertion was already consumed. The session exchange must present a fresh assertion; retry the exchange.",
		};
		// The edge sends fixed public wording, never upstream detail; forward it
		// so an unclassified rejection still says why, not only its status.
		const edgeReason =
			isRecord(payload) && typeof payload.error === "string" && payload.error
				? `: ${payload.error}`
				: "";
		throw new ExternalAgentSessionExchangeError(
			code,
			(code && messages[code]) ??
				`External-agent session exchange failed (${response.status}${code ? `, ${code}` : ""})${edgeReason}. Inspect agent status before retrying; server-side issuance may have changed.`,
		);
	}
	return ExternalAgentSessionExchangeOutputSchema.parse(payload);
}

export function endedSessionRecoveryMessage(
	session: Pick<StoredExternalAgentSession, "externalSessionKey" | "harness">,
	staleLocalSessionRemoved: boolean,
): string {
	return [
		`External Agent-Session "${session.externalSessionKey}" has ended and cannot be reopened.`,
		...(staleLocalSessionRemoved
			? ["The stale local session was removed."]
			: []),
		"Start a fresh immutable session before retrying:",
		`  export TEDIX_AGENT_SESSION="${session.harness}:$(uuidgen | tr 'A-Z' 'a-z')"`,
		"  tedix agent start --agent-harness-version <version> --model-provider <provider> --model-id <id> [--model-version <snapshot>]",
		"  export TEDIX_EXTERNAL_AGENT=<principal-key>",
	].join("\n");
}

export async function exchangeStoredSession(
	workspace: string,
	profile: StoredExternalAgentProfile,
	stored: StoredExternalAgentSession,
	options: SessionExchangeOptions,
	adoptLate?: (pending: Promise<ExternalAgentSessionExchangeOutput>) => void,
): Promise<ExternalAgentSessionExchangeOutput> {
	try {
		return await exchangeSession(
			profile,
			{
				externalSessionKey: stored.externalSessionKey,
				harness: stored.harness,
				harnessVersion: stored.harnessVersion,
				modelProvider: stored.modelProvider,
				modelId: stored.modelId,
				modelVersion: stored.modelVersion,
			},
			options,
			adoptLate,
		);
	} catch (error) {
		if (
			error instanceof ExternalAgentSessionExchangeError &&
			error.code === "session_ended"
		) {
			removeExternalAgentSession(workspace, stored.externalSessionKey);
			throw new Error(endedSessionRecoveryMessage(stored, true), {
				cause: error,
			});
		}
		throw error;
	}
}
