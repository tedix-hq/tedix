import { homedir } from "node:os";
import { join } from "node:path";
import type {
	OAuthDiscoveryState,
	StoredOAuthClientInformation,
	StoredOAuthTokens,
} from "@modelcontextprotocol/client";
import type {
	ConnectSelection,
	CredentialStoreOpts,
	WorkspaceCredential,
} from "./credential-store";
import { isValidSelectedOrganizations } from "./oauth-tenant";

export interface CredentialStore {
	version: 2;
	current: string | null;
	workspaces: Record<string, WorkspaceCredential>;
}

export function resolveCredDir(opts?: CredentialStoreOpts): string {
	return (
		opts?.configDir ??
		process.env.TEDIX_CONFIG_DIR ??
		join(opts?.homeDir ?? homedir(), ".tedix")
	);
}

export function resolveCredPath(opts?: CredentialStoreOpts): string {
	return join(resolveCredDir(opts), "credentials.json");
}

export function emptyStore(): CredentialStore {
	return { version: 2, current: null, workspaces: {} };
}

// Read only canonical grant state. Unknown properties never supply authority.
export function coerceWorkspace(value: unknown): WorkspaceCredential | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (typeof v.loginId !== "string") return null;
	const cred: WorkspaceCredential = { loginId: v.loginId };
	if (v.oauthRefreshInvalidated === true) cred.oauthRefreshInvalidated = true;
	if (v.oauthRefreshFailure === "account-mismatch")
		cred.oauthRefreshFailure = v.oauthRefreshFailure;
	if (v.oauthRefreshPending === true) cred.oauthRefreshPending = true;
	if (
		typeof v.accessTokenExpiresAtSeconds === "number" &&
		Number.isFinite(v.accessTokenExpiresAtSeconds)
	) {
		cred.accessTokenExpiresAtSeconds = v.accessTokenExpiresAtSeconds;
	}
	if (typeof v.mcpUrl === "string") cred.mcpUrl = v.mcpUrl;
	if (typeof v.oauthResourceUrl === "string") {
		cred.oauthResourceUrl = v.oauthResourceUrl;
	}
	if (typeof v.org === "string") cred.org = v.org;
	if (
		v.oauthScopeProfile === "read" ||
		v.oauthScopeProfile === "member" ||
		v.oauthScopeProfile === "admin" ||
		v.oauthScopeProfile === "platform-admin"
	)
		cred.oauthScopeProfile = v.oauthScopeProfile;
	if (v.oauthTokens !== undefined) {
		const tokens = v.oauthTokens;
		if (typeof tokens !== "object" || tokens === null || Array.isArray(tokens))
			return null;
		const record = tokens as Record<string, unknown>;
		if (
			typeof record.access_token !== "string" ||
			typeof record.token_type !== "string" ||
			["refresh_token", "scope", "id_token", "issuer"].some(
				(key) => record[key] !== undefined && typeof record[key] !== "string",
			)
		)
			return null;
		const { expires_in, ...grant } = record;
		// Invalid duration is unknown, not a reason to discard a usable grant.
		cred.oauthTokens = {
			...grant,
			...(typeof expires_in === "number" &&
			Number.isFinite(expires_in) &&
			expires_in >= 0
				? { expires_in }
				: {}),
		} as StoredOAuthTokens;
	}
	if (v.oauthClientInformation !== undefined) {
		const client = v.oauthClientInformation;
		if (typeof client !== "object" || client === null || Array.isArray(client))
			return null;
		const record = client as Record<string, unknown>;
		if (
			typeof record.client_id !== "string" ||
			["client_secret", "issuer", "token_endpoint_auth_method"].some(
				(key) => record[key] !== undefined && typeof record[key] !== "string",
			)
		)
			return null;
		cred.oauthClientInformation = client as StoredOAuthClientInformation;
	}

	const selection = v.connectSelection;
	if (
		typeof selection === "object" &&
		selection !== null &&
		typeof (selection as ConnectSelection).consentId === "string" &&
		typeof (selection as ConnectSelection).subject === "string" &&
		isValidSelectedOrganizations((selection as ConnectSelection).organizations)
	) {
		const { consentId, subject, organizations } = selection as ConnectSelection;
		cred.connectSelection = { consentId, subject, organizations };
	}
	if (
		typeof v.oauthDiscoveryState === "object" &&
		v.oauthDiscoveryState !== null
	) {
		cred.oauthDiscoveryState = v.oauthDiscoveryState as OAuthDiscoveryState;
	}
	return cred;
}

// Effective current workspace for an already-loaded store: the explicit pointer
// when it names a live workspace, else the sole workspace when exactly one
// exists, else null.
export function currentOf(store: CredentialStore): string | null {
	const names = Object.keys(store.workspaces);
	if (store.current && store.current in store.workspaces) return store.current;
	if (names.length === 1) return names[0] ?? null;
	return null;
}
