import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import type { SelectedConnectionCredential } from "@tedix/api-contract/schemas/connection-credentials";
import type { ConnectionCapability } from "@tedix/api-contract/schemas/connections";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	type ConnectionRecovery,
	readConnectionRecovery,
} from "@tedix/mcp-shared/tool-result";
import { callApiRpc } from "../lib/rpc";
import type { ToolExecutionContext } from "./handler-types";
import type { ConnectionCredentialReceipt } from "./types";

/**
 * Result of a credential-fetch attempt. `status`/`detail` are populated only
 * on a genuine upstream failure (non-404 RPC error or thrown exception) so
 * callers can surface the real cause instead of the generic "not connected"
 * message — a 403/500 masked as "credential not found" sends operators to
 * the connections pages to fix something that isn't broken there.
 */
export interface CredentialFetchResult {
	token: string | null;
	selectedCredential?: SelectedConnectionCredential;
	status?: number;
	detail?: string;
	/** The lookup did not answer in time; the credential may well exist. */
	retryable?: true;
}

/** Vault reads can refresh a provider token, so allow more than a plain D1 read. */
export const CREDENTIAL_LOOKUP_TIMEOUT_MS = 10_000;

export function credentialLookup(
	ctx: ToolExecutionContext<ToolConfig>,
	path: string,
	input: unknown,
	headers: Record<string, string>,
) {
	return callApiRpc(ctx.env, path, input, {
		headers,
		timeoutMs: CREDENTIAL_LOOKUP_TIMEOUT_MS,
		signal: ctx.signal,
	});
}

/** A lookup that ran out of time is unavailable, not a missing credential. */
export function credentialLookupTimeout(
	ctx: ToolExecutionContext<ToolConfig>,
	error: unknown,
): CredentialFetchResult | undefined {
	if (ctx.signal?.aborted) throw error;
	if (
		!(error instanceof Error) ||
		!/ timed out after \d+ms$/.test(error.message)
	)
		return undefined;
	return {
		token: null,
		status: 503,
		detail: `Connection credential lookup timed out after ${CREDENTIAL_LOOKUP_TIMEOUT_MS}ms; retry shortly`,
		retryable: true,
	};
}

/** HTTP status for a tool call refused because its credential was not resolved. */
export function credentialFailureStatus(result: CredentialFetchResult): number {
	if (result.retryable) return 503;
	return result.status === 403 ? 403 : 401;
}

export interface ForwardedConnectionCredential {
	selectedCredential?: SelectedConnectionCredential;
	headerName: string;
	headerValue: string;
}

export function connectionCredentialReceipt(
	forwarded: ForwardedConnectionCredential | undefined,
	headers: Record<string, string>,
): ConnectionCredentialReceipt | undefined {
	if (!forwarded?.selectedCredential) return undefined;
	const selected = forwarded.selectedCredential;
	const name = forwarded.headerName.toLowerCase();
	const matches = Object.entries(headers).filter(
		([key]) => key.toLowerCase() === name,
	);
	if (matches.length !== 1 || matches[0]?.[1] !== forwarded.headerValue)
		return undefined;
	return {
		scope: selected.scope === "user" ? "personal" : "organization",
		providerId: selected.providerId,
		organizationId: selected.organizationId,
		...(selected.connectionInstanceId
			? { connectionInstanceId: selected.connectionInstanceId }
			: { account: "default" }),
	};
}

/**
 * Only an exact account lookup that proved absence can offer continuation —
 * a 404 (nothing on file) or a 422 (stored consent needs renewal). The
 * credential-resolution RPC answers 422 only for `reconnectNeeded`, which is
 * the same "reconnect this account" continuation.
 */
export function buildCredentialRecovery(
	result: CredentialFetchResult,
	selection: {
		providerId: string;
		connectionInstanceId?: string;
		scope?: string;
		scopes?: string[];
	},
): ConnectionRecovery | undefined {
	if (result.token || (result.status !== 404 && result.status !== 422))
		return undefined;
	return (
		readConnectionRecovery({ ...selection, scopes: selection.scopes ?? [] }) ??
		undefined
	);
}

/**
 * The generic "not connected" message is only accurate for a real 404 (no
 * credential on file) or the absence of a status entirely (e.g. missing
 * caller identity). Any other status means the credential exists but the
 * fetch itself failed — surface that instead so operators don't get sent to
 * the connections pages to "fix" a connection that was never the problem.
 */
export function buildCredentialErrorMessage(
	result: CredentialFetchResult,
	/** The credential scope the tool asked for; "hybrid" may be either owner. */
	scope?: string,
): string {
	const genericMessage =
		"Connection credential not found. Connect the provider in My accounts (/account/connections), or ask an administrator to connect it for the organization in Admin > Connections.";
	const normalizedDetail = result.detail?.replace(/\s+/g, " ").trim();
	const maxDetailLength = 300;
	const detail =
		normalizedDetail && normalizedDetail.length > maxDetailLength
			? `${normalizedDetail.slice(0, maxDetailLength - 3).trimEnd()}...`
			: normalizedDetail;
	if (result.retryable && detail) return detail;
	if (
		result.status === 403 &&
		result.detail?.includes("Not granted for this connection")
	) {
		// The account owner, not an administrator, chooses who uses a personal account.
		if (scope === "user")
			return "This tedi, skill revision or agent is not allowed to use this personal connection. The account owner can allow it in My accounts (/account/connections) under Details > Who can use this.";
		if (scope === "hybrid")
			return "This tedi, skill revision or agent is not allowed to use this connection. For a personal account, the owner can allow it in My accounts (/account/connections); for an organization account, ask an administrator in Admin > Connections.";
		return "This tedi or skill revision is not allowed to use this organization connection. Ask an administrator to grant access in Admin > Connections.";
	}
	if (result.status !== undefined && result.status !== 404) {
		return `Connection credential lookup failed (status ${result.status})${
			detail ? `: ${detail}` : ""
		}`;
	}
	if (detail) {
		return `${genericMessage} (${detail})`;
	}
	return genericMessage;
}

/**
 * A refused call for a missing account or missing provider scope carries the
 * exact connect/consent URL — the same setup link `get_connections_overview`
 * exposes. The credential-resolution RPC answers 422 only when a stored
 * credential needs renewed consent (`reconnectNeeded`), so it maps to
 * `needs_reauth` rather than a generic lookup failure.
 */
export function buildCredentialErrorData(
	result: CredentialFetchResult,
	selection: {
		providerId: string;
		connectionInstanceId?: string;
		scope?: string;
		preference?: "user-first" | "tenant-first";
		scopes?: string[];
	},
) {
	const reconnectNeeded = !result.token && result.status === 422;
	if (
		result.retryable ||
		result.token ||
		(result.status !== 404 && !reconnectNeeded)
	) {
		const error = buildCredentialErrorMessage(result, selection.scope);
		return result.retryable ? { error, retryable: true as const } : { error };
	}
	const personal =
		selection.scope === "user" ||
		(selection.scope === "hybrid" && selection.preference !== "tenant-first");
	const scopes = selection.scopes ?? [];
	const setupUrl = buildConnectionSetupUrl({
		...selection,
		scope: personal ? "user" : "tenant",
		scopes,
	});
	const reason = reconnectNeeded
		? "This connection needs renewed permission."
		: "No account or API key is connected.";
	const action = personal ? "Open" : "Ask an administrator to open";
	return {
		error: `${reason} ${action} ${setupUrl} to ${reconnectNeeded ? "reconnect" : "finish setup"}.`,
		capability: {
			id: selection.providerId,
			label: "Required access",
			state: reconnectNeeded ? "needs_reauth" : "not_configured",
			requiredScopes: scopes,
			verified: true,
			setupUrl,
		} satisfies ConnectionCapability,
	};
}
