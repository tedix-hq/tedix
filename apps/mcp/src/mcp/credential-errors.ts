import { CONNECTION_ACCESS_LIST_NAMES } from "@tedix/api-contract/schemas/connection-credentials";
import { buildConnectionSetupUrl } from "@tedix/api-contract/utils/connection-capabilities";
import {
	type CredentialAccountScope,
	CredentialLookupErrorDataSchema,
	type SelectedConnectionCredential,
} from "@tedix/api-contract/schemas/connection-credentials";
import type { ConnectionCapability } from "@tedix/api-contract/schemas/connections";
import { type ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	type ConnectionRecovery,
	readConnectionRecovery,
} from "@tedix/mcp-shared/tool-result";
import { isRecord } from "@tedix/api-contract/utils/is-record";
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
	/** The accounts that can fix a refused lookup, as the API resolved them. */
	accountScopes?: CredentialAccountScope[];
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

/** The accounts the API named on a refused lookup, if it named any. */
export function refusedAccountScopes(
	data: unknown,
): Pick<CredentialFetchResult, "accountScopes"> {
	const parsed = CredentialLookupErrorDataSchema.safeParse(
		isRecord(data) ? data.data : undefined,
	);
	return parsed.success ? { accountScopes: parsed.data.accountScopes } : {};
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
		const lists = Object.values(CONNECTION_ACCESS_LIST_NAMES)
			.filter((name) => result.detail?.includes(`"${name}"`))
			.map((name) => `"${name}"`)
			.join(" and ");
		const setting = `Details > Who can use this account${lists ? `, in the list ${lists}` : ""}`;
		// The account owner, not an administrator, chooses who uses a personal account.
		if (scope === "user")
			return `This tedi, skill revision or agent is not allowed to use this personal connection. The account owner can allow it in My accounts (/account/connections) under ${setting}.`;
		if (scope === "hybrid")
			return `This tedi, skill revision or agent is not allowed to use this connection. For a personal account, the owner can allow it in My accounts (/account/connections); for an organization account, ask an administrator in Admin > Connections. The setting is under ${setting}.`;
		return `This tedi or skill revision is not allowed to use this organization connection. Ask an administrator to grant access in Admin > Connections under ${setting}.`;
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
 *
 * A "hybrid" tool accepts either account and only the API knows which one it
 * used, so the link follows the API's answer, never the tool's preference.
 * Without that answer the message names both places.
 */
export function buildCredentialErrorData(
	result: CredentialFetchResult,
	selection: {
		providerId: string;
		connectionInstanceId?: string;
		scope?: string;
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
	const accountScopes: CredentialAccountScope[] =
		selection.scope === "user"
			? ["user"]
			: selection.scope === "hybrid"
				? (result.accountScopes ?? ["tenant", "user"])
				: ["tenant"];
	const scopes = selection.scopes ?? [];
	const link = (scope: CredentialAccountScope) =>
		buildConnectionSetupUrl({ ...selection, scope, scopes });
	const setupUrl = link(accountScopes[0]!);
	return {
		error: credentialRecoveryMessage(reconnectNeeded, accountScopes, link),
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

function credentialRecoveryMessage(
	reconnectNeeded: boolean,
	accountScopes: CredentialAccountScope[],
	link: (scope: CredentialAccountScope) => string,
): string {
	const reason = reconnectNeeded
		? "This connection needs renewed permission."
		: "No account or API key is connected.";
	if (accountScopes.includes("tenant") && accountScopes.includes("user"))
		return reconnectNeeded
			? `${reason} For a personal account, its owner can open ${link("user")} to reconnect. For an organization account, ask an administrator to open ${link("tenant")} to reconnect.`
			: `${reason} Open ${link("user")} to connect a personal account, or ask an administrator to open ${link("tenant")} to connect one for the organization.`;
	if (accountScopes.includes("tenant"))
		return `${reason} Ask an administrator to open ${link("tenant")} to ${reconnectNeeded ? "reconnect" : "finish setup"}.`;
	return reconnectNeeded
		? `${reason} The account owner can open ${link("user")} to reconnect.`
		: `${reason} Open ${link("user")} to finish setup.`;
}
