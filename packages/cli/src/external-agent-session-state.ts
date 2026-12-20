import type { ExternalAgentSessionExchangeOutput } from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { writeExternalAgentCredential } from "./external-agent-credential-cache";
import type {
	StoredExternalAgentProfile,
	StoredExternalAgentSession,
} from "./external-agent-store";
import { resolveAgentSession } from "./work-identity";

export interface ExternalAgentSessionTuple {
	externalSessionKey: string;
	harness: string;
	harnessVersion: string;
	modelProvider: string;
	modelId: string;
	modelVersion: string;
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
