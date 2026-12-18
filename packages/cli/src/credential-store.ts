import { randomUUID } from "node:crypto";
import { withFileLockSync } from "./local-file-lock";
import { isValidSelectedOrganizations } from "./oauth-tenant";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type {
	OAuthDiscoveryState,
	StoredOAuthClientInformation,
	StoredOAuthTokens,
} from "@modelcontextprotocol/client";

export interface CredentialStoreOpts {
	configDir?: string;
	homeDir?: string;
}

export interface WorkspaceCredential {
	loginId: string;
	accessTokenExpiresAtSeconds?: number;
	oauthRefreshInvalidated?: boolean;
	oauthRefreshFailure?: "account-mismatch";
	/** A refresh may have consumed this token; only its saved replacement clears this. */
	oauthRefreshPending?: boolean;
	// Optional per-resource OAuth metadata (used to target + refresh the right
	// `*-unified` MCP gateway). Present only when the login flow captured them.
	mcpUrl?: string;
	oauthResourceUrl?: string;
	org?: string;
	oauthScopeProfile?: "read" | "member" | "admin" | "platform-admin";
	oauthTokens?: StoredOAuthTokens;
	oauthClientInformation?: StoredOAuthClientInformation;
	oauthDiscoveryState?: OAuthDiscoveryState;
	/**
	 * Organizations Connect reported for a sign-in whose token carries no
	 * selection (a skipped consent screen). Bound to that token's consent ID and
	 * subject. A routing hint only: Connect checks the live grant on every call.
	 */
	connectSelection?: ConnectSelection;
}

export interface ConnectSelection {
	consentId: string;
	subject: string;
	organizations: string[];
}

export const DEFAULT_WORKSPACE = "default";

interface CredentialStore {
	version: 2;
	current: string | null;
	workspaces: Record<string, WorkspaceCredential>;
}

function resolveCredDir(opts?: CredentialStoreOpts): string {
	return (
		opts?.configDir ??
		process.env.TEDIX_CONFIG_DIR ??
		join(opts?.homeDir ?? homedir(), ".tedix")
	);
}

/**
 * Directory holding this machine's Tedix credential state. Exported so the
 * refresh lock can live beside the credentials it serialises access to,
 * including under TEDIX_CONFIG_DIR in tests.
 */
export function credentialDirectory(opts?: CredentialStoreOpts): string {
	return resolveCredDir(opts);
}

function resolveCredPath(opts?: CredentialStoreOpts): string {
	return join(resolveCredDir(opts), "credentials.json");
}

function emptyStore(): CredentialStore {
	return { version: 2, current: null, workspaces: {} };
}

// Read only canonical grant state. Unknown properties never supply authority.
function coerceWorkspace(value: unknown): WorkspaceCredential | null {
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
function currentOf(store: CredentialStore): string | null {
	const names = Object.keys(store.workspaces);
	if (store.current && store.current in store.workspaces) return store.current;
	if (names.length === 1) return names[0] ?? null;
	return null;
}

// Empty stores standing in for an existing file this CLI cannot read. Saving
// one first moves that file aside so other saved logins are not overwritten.
const unreadableStores = new WeakSet<CredentialStore>();

function unreadableStore(): CredentialStore {
	const store = emptyStore();
	unreadableStores.add(store);
	return store;
}

// Single read path. Fail-soft: corrupt/unreadable files surface a diagnostic and
// resolve to an empty store; invalid entries are dropped with a per-workspace
// diagnostic while valid siblings survive.
function loadStore(opts?: CredentialStoreOpts): CredentialStore {
	const path = resolveCredPath(opts);
	if (!existsSync(path)) return emptyStore();
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch {
		console.error(
			"[tedix] credentials.json is corrupt or unreadable — run `tedix login` to re-authenticate.",
		);
		return unreadableStore();
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		// The credentials file exists but is not valid JSON — surface a clear
		// diagnostic so the user knows to re-authenticate.
		console.error(
			"[tedix] credentials.json is corrupt or unreadable — run `tedix login` to re-authenticate.",
		);
		return unreadableStore();
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		console.error(
			"[tedix] credentials.json is corrupt or unreadable — run `tedix login` to re-authenticate.",
		);
		return unreadableStore();
	}
	const obj = parsed as Record<string, unknown>;

	if (obj.version !== 2) {
		console.error(
			"[tedix] credentials.json has an unsupported format — run `tedix login` to create a current workspace store.",
		);
		return unreadableStore();
	}

	const workspaces: Record<string, WorkspaceCredential> = {};
	const workspacesRaw = obj.workspaces;
	if (typeof workspacesRaw === "object" && workspacesRaw !== null) {
		for (const [name, entry] of Object.entries(
			workspacesRaw as Record<string, unknown>,
		)) {
			const cred = coerceWorkspace(entry);
			if (!cred) {
				console.error(
					`[tedix] credentials.json workspace "${name}" is missing required fields — run \`tedix login --workspace ${name}\`.`,
				);
				continue;
			}
			workspaces[name] = cred;
		}
	}
	let current: string | null =
		typeof obj.current === "string" ? obj.current : null;
	// A pointer to a dropped/absent workspace is treated as unset.
	if (current !== null && !(current in workspaces)) current = null;
	return { version: 2, current, workspaces };
}

// Single write path. Preserves the perms hardening of the original store.
// Persists only canonical credential fields: an invalid `savedWorkspace`
// credential throws before anything is written; other invalid entries are dropped.
function saveStore(
	store: CredentialStore,
	opts?: CredentialStoreOpts,
	savedWorkspace?: string,
): void {
	const workspaces: Record<string, WorkspaceCredential> = {};
	for (const [name, credential] of Object.entries(store.workspaces)) {
		const coerced = coerceWorkspace(credential);
		if (coerced) {
			workspaces[name] = coerced;
		} else if (name === savedWorkspace) {
			throw new Error(
				`[tedix] refusing to save workspace "${name}": the credential is missing required fields or has invalid OAuth tokens.`,
			);
		}
	}
	const dir = resolveCredDir(opts);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const path = resolveCredPath(opts);
	if (unreadableStores.has(store) && existsSync(path)) {
		// Keep the original bytes (other logins, or a newer CLI's format). If the
		// move fails, the error propagates and credentials.json is unchanged.
		const backup = `${path}.unreadable-${new Date().toISOString().replace(/[:.]/g, "-")}`;
		renameSync(path, backup);
		console.error(
			`[tedix] Moved the unreadable credentials.json to ${backup} before saving; its saved logins are kept there.`,
		);
	}
	const temporary = join(
		dir,
		`.credentials-${process.pid}-${randomUUID()}.tmp`,
	);
	try {
		writeFileSync(
			temporary,
			JSON.stringify({ ...store, version: 2, workspaces }, null, 2),
			{ mode: 0o600, flag: "wx" },
		);
		renameSync(temporary, path);
	} finally {
		rmSync(temporary, { force: true });
	}
}

export function readWorkspaceCredentials(
	workspace: string,
	opts?: CredentialStoreOpts,
): WorkspaceCredential | null {
	const store = loadStore(opts);
	// Absence is normal (no diagnostic).
	return store.workspaces[workspace] ?? null;
}

/** The saved organizations for a skipped-consent Connect sign-in, if any. */
export function findConnectSelection(
	consentId: string,
	subject: string,
	opts?: CredentialStoreOpts,
): string[] | undefined {
	return Object.values(loadStore(opts).workspaces).find(
		(cred) =>
			cred.connectSelection?.consentId === consentId &&
			cred.connectSelection.subject === subject,
	)?.connectSelection?.organizations;
}

export class CredentialWriteConflictError extends Error {
	constructor() {
		super(
			"Credentials changed during renewal; retry using the current workspace login.",
		);
		this.name = "CredentialWriteConflictError";
	}
}

export function writeWorkspaceCredentials(
	workspace: string,
	cred: WorkspaceCredential,
	opts?: CredentialStoreOpts,
	expectedCredential?: WorkspaceCredential,
): void {
	return withFileLockSync(join(resolveCredDir(opts), "locks", "store"), () => {
		const store = loadStore(opts);
		if (expectedCredential) {
			const current = store.workspaces[workspace];
			if (
				!current ||
				current.oauthTokens?.access_token !==
					expectedCredential.oauthTokens?.access_token ||
				current.oauthTokens?.refresh_token !==
					expectedCredential.oauthTokens?.refresh_token ||
				current.oauthRefreshPending !== expectedCredential.oauthRefreshPending
			) {
				throw new CredentialWriteConflictError();
			}
		}
		const current = store.workspaces[workspace];
		// Metadata saves from a stale provider cannot make a consumed token reusable.
		store.workspaces[workspace] =
			current?.oauthRefreshPending &&
			current.oauthTokens?.refresh_token === cred.oauthTokens?.refresh_token &&
			!expectedCredential?.oauthRefreshPending
				? { ...cred, oauthRefreshPending: true }
				: cred;
		// Upsert only — the current pointer is left as-is.
		saveStore(store, opts, workspace);
	});
}

export function getCurrentWorkspace(opts?: CredentialStoreOpts): string | null {
	return currentOf(loadStore(opts));
}

export function setCurrentWorkspace(
	workspace: string,
	opts?: CredentialStoreOpts,
): void {
	return withFileLockSync(join(resolveCredDir(opts), "locks", "store"), () => {
		const store = loadStore(opts);
		if (!(workspace in store.workspaces)) {
			throw new Error(
				`[tedix] workspace "${workspace}" is not present — run \`tedix login --workspace ${workspace}\` first.`,
			);
		}
		store.current = workspace;
		saveStore(store, opts);
	});
}

export interface WorkspaceSummary {
	name: string;
	mcpUrl?: string;
	org?: string;
	loginId: string;
	accessTokenExpiresAtSeconds?: number;
	current: boolean;
}

export function listWorkspaces(opts?: CredentialStoreOpts): WorkspaceSummary[] {
	const store = loadStore(opts);
	const current = currentOf(store);
	return Object.entries(store.workspaces)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([name, cred]) => ({
			name,
			mcpUrl: cred.mcpUrl,
			org: cred.org,
			loginId: cred.loginId,
			accessTokenExpiresAtSeconds: cred.accessTokenExpiresAtSeconds,
			current: name === current,
		}));
}

export function removeWorkspace(
	workspace: string,
	opts?: CredentialStoreOpts,
): void {
	return withFileLockSync(join(resolveCredDir(opts), "locks", "store"), () => {
		const store = loadStore(opts);
		if (!(workspace in store.workspaces)) return;
		const wasCurrent = currentOf(store) === workspace;
		delete store.workspaces[workspace];
		if (wasCurrent) {
			const remaining = Object.keys(store.workspaces).sort();
			store.current = remaining[0] ?? null;
		}
		saveStore(store, opts);
	});
}

export function clearAllCredentials(opts?: CredentialStoreOpts): void {
	withFileLockSync(join(resolveCredDir(opts), "locks", "store"), () => {
		rmSync(resolveCredPath(opts), { force: true });
	});
}
