import { createHash, randomUUID } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { CLI_VERSION, IS_STANDALONE_BUILD } from "./shared";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { credentialDirectory } from "./credential-store";
import { resolveCliSelectors } from "./organization-target";
import { beginFileLock, withFileLockSync } from "./local-file-lock";

export interface ExternalAgentStoreOptions {
	configDir?: string;
	homeDir?: string;
	/** The organization a command targets; defaults to TEDIX_ORGANIZATION. */
	organization?: string;
}

export interface StoredExternalAgentSession {
	id: string;
	externalSessionKey: string;
	harness: string;
	harnessVersion: string;
	modelProvider: string;
	modelId: string;
	modelVersion: string;
	startedAt: string;
	/** When this CLI last stored the session; local bookkeeping, not part of its binding. */
	openedAt?: string;
}

export interface StoredExternalAgentProfile {
	organizationId: string;
	/** Slug and tenant id that also name `organizationId` (e.g. `tedix`). */
	organizationAliases?: string[];
	principalId: string;
	key: string;
	displayName: string;
	/** Missing means stored. A lane store ("proxy") keeps only its session credential. */
	credentialSource?: "stored" | "proxy";
	/** The principal's own AIH M2M client; its token authorizes only the session exchange. Never render it. */
	aihClient?: StoredAihClient;
	scopes: string[];
	mcpUrl: string;
	createdAt: string;
	/** Set when the owner chose this name (first setup or `agent rename`). */
	displayNameConfirmedAt?: string;
	sessions: Record<string, StoredExternalAgentSession>;
}

export interface StoredAihClient {
	clientId: string;
	clientSecret: string;
	tokenUrl: string;
	resource: string;
}

function coerceAihClient(value: unknown): StoredAihClient | null {
	if (!isRecord(value)) return null;
	const fields = ["clientId", "clientSecret", "tokenUrl", "resource"] as const;
	if (fields.some((field) => typeof value[field] !== "string" || !value[field]))
		return null;
	return {
		clientId: value.clientId as string,
		clientSecret: value.clientSecret as string,
		tokenUrl: value.tokenUrl as string,
		resource: value.resource as string,
	};
}

export interface CachedAgentCredential {
	binding: string;
	accessToken: string;
	/** When to stop reusing this credential and exchange a new one. */
	expiresAt: number;
	/** When the gateway stops honoring it; absent in older cache files. */
	validUntil?: number;
}

function credentialUsableUntil(credential: CachedAgentCredential): number {
	return Math.max(credential.expiresAt, credential.validUntil ?? 0);
}

const MINIMUM_SESSION_STORE_CLI_VERSION = "0.41.4";

class MinimumCliVersionError extends Error {}

function requireSessionStoreVersion(
	minimum = MINIMUM_SESSION_STORE_CLI_VERSION,
): void {
	if (!Bun.semver.satisfies(CLI_VERSION, `>=${minimum}`))
		throw new MinimumCliVersionError(
			`Session credential store requires Tedix CLI ${minimum} or newer; installed version is ${CLI_VERSION}. Upgrade and restart every runner before migrating.`,
		);
}

function credentialPath(
	workspace: string,
	binding: string,
	options?: ExternalAgentStoreOptions,
): string {
	const slot = createHash("sha256").update(workspace).digest("hex");
	return join(
		resolveStoreDir(options),
		"agent-session-tokens",
		slot,
		`${binding}.json`,
	);
}

function readCredential(
	workspace: string,
	binding: string,
	options?: ExternalAgentStoreOptions,
): CachedAgentCredential | undefined {
	const credential = readStoredCredential(workspace, binding, options);
	return credential && credentialUsableUntil(credential) > Date.now()
		? credential
		: undefined;
}

/** The stored credential for this binding, usable or not. */
function readStoredCredential(
	workspace: string,
	binding: string,
	options?: ExternalAgentStoreOptions,
): CachedAgentCredential | undefined {
	let value: unknown;
	try {
		value = JSON.parse(
			readFileSync(credentialPath(workspace, binding, options), "utf8"),
		);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		if (error instanceof SyntaxError)
			throw new Error("Invalid session credential file");
		throw error;
	}
	if (
		!isRecord(value) ||
		value.version !== 1 ||
		value.binding !== binding ||
		typeof value.accessToken !== "string" ||
		!value.accessToken ||
		typeof value.expiresAt !== "number" ||
		!Number.isFinite(value.expiresAt)
	)
		throw new Error("Invalid session credential file");
	if (typeof value.minimumCliVersion !== "string")
		throw new Error("Missing session credential CLI version");
	requireSessionStoreVersion(value.minimumCliVersion);
	const credential: CachedAgentCredential = {
		binding,
		accessToken: value.accessToken,
		expiresAt: value.expiresAt,
		...(typeof value.validUntil === "number" &&
		Number.isFinite(value.validUntil)
			? { validUntil: value.validUntil }
			: {}),
	};
	return credential;
}

function writeCredential(
	workspace: string,
	credential: CachedAgentCredential,
	options?: ExternalAgentStoreOptions,
): void {
	const path = credentialPath(workspace, credential.binding, options);
	const dir = dirname(path);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(
			temp,
			JSON.stringify({
				version: 1,
				minimumCliVersion: IS_STANDALONE_BUILD
					? MINIMUM_SESSION_STORE_CLI_VERSION
					: CLI_VERSION,
				...credential,
			}),
			{ mode: 0o600, flag: "wx" },
		);
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

/** Never reuse or copy legacy tokens. Keep unexpired entries for older readers. */
function pruneCompanionCredentials(
	options?: ExternalAgentStoreOptions,
): number {
	const path = join(
		resolveStoreDir(options),
		"external-agent-credentials.json",
	);
	if (!existsSync(path)) return 0;
	let value: unknown;
	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		throw new Error(
			"Could not read the companion credential file for expiry cleanup",
		);
	}
	if (!isRecord(value)) throw new Error("Invalid companion credential file");
	const retained: Record<string, Record<string, unknown>> = {};
	let count = 0;
	for (const [slot, entries] of Object.entries(value)) {
		if (!isRecord(entries))
			throw new Error("Invalid companion credential entries");
		for (const [binding, entry] of Object.entries(entries)) {
			if (
				!isRecord(entry) ||
				typeof entry.expiresAt !== "number" ||
				!Number.isFinite(entry.expiresAt)
			)
				throw new Error("Invalid companion credential expiry");
			if (entry.expiresAt > Date.now()) {
				(retained[slot] ??= {})[binding] = entry;
				count++;
			}
		}
	}
	if (count === 0) rmSync(path);
	else {
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			writeFileSync(temp, JSON.stringify(retained), {
				mode: 0o600,
				flag: "wx",
			});
			renameSync(temp, path);
		} finally {
			rmSync(temp, { force: true });
		}
	}
	return count;
}

/**
 * A bootstrap or stored-key migration parked on an owner approval.
 * The next start of the same slot retries the identical call with this id
 * instead of opening another request.
 */
export interface PendingBootstrapApproval {
	approvalRequestId: string;
	/** The exact enrollment arguments the approval is bound to. */
	input: Record<string, unknown>;
	requestedAt: string;
}

interface ExternalAgentStore {
	version: 1 | 2;
	profileAliases?: Record<string, string>;
	minimumCliVersion?: string;
	workspaces: Record<string, StoredExternalAgentProfile>;
	bootstrapApprovals?: Record<string, PendingBootstrapApproval>;
}

/** A sandboxed lane reads only the store its dispatcher wrote for that lane. */
export const LANE_AGENT_STORE_ENV = "TEDIX_LANE_AGENT_STORE";

export function laneAgentStoreActive(): boolean {
	return Boolean(process.env[LANE_AGENT_STORE_ENV]?.trim());
}

/** Default principal keys share one machine key across workspaces and runners. */
export function localExternalAgentMachineKey(): string {
	const dir = credentialDirectory();
	const path = join(dir, "external-agent-machine-key");
	return withFileLockSync(join(dir, "external-agent-machine-key.lock"), () => {
		if (existsSync(path)) {
			const key = readFileSync(path, "utf8").trim();
			if (!/^[0-9a-f]{32}$/.test(key))
				throw new Error("The stored external-agent machine key is invalid.");
			return key;
		}
		const key = randomUUID().replaceAll("-", "");
		const temp = `${path}.${key}.tmp`;
		try {
			writeFileSync(temp, `${key}\n`, { mode: 0o600, flag: "wx" });
			renameSync(temp, path);
		} finally {
			rmSync(temp, { force: true });
		}
		return key;
	});
}

function resolveStoreDir(options?: ExternalAgentStoreOptions): string {
	return (
		options?.configDir ??
		(process.env[LANE_AGENT_STORE_ENV]?.trim() || undefined) ??
		process.env.TEDIX_CONFIG_DIR ??
		join(options?.homeDir ?? homedir(), ".tedix")
	);
}

export function externalAgentStorePath(
	options?: ExternalAgentStoreOptions,
): string {
	return join(resolveStoreDir(options), "external-agents.json");
}

function coerceSession(value: unknown): StoredExternalAgentSession | null {
	if (!isRecord(value)) return null;
	const required = [
		"id",
		"externalSessionKey",
		"harness",
		"harnessVersion",
		"modelProvider",
		"modelId",
		"modelVersion",
		"startedAt",
	] as const;
	if (required.some((field) => typeof value[field] !== "string")) return null;
	return {
		id: value.id as string,
		externalSessionKey: value.externalSessionKey as string,
		harness: value.harness as string,
		harnessVersion: value.harnessVersion as string,
		modelProvider: value.modelProvider as string,
		modelId: value.modelId as string,
		modelVersion: value.modelVersion as string,
		startedAt: value.startedAt as string,
		...(typeof value.openedAt === "string" ? { openedAt: value.openedAt } : {}),
	};
}

function coerceProfile(value: unknown): StoredExternalAgentProfile | null {
	if (!isRecord(value)) return null;
	const required = [
		"organizationId",
		"principalId",
		"key",
		"displayName",
		"mcpUrl",
		"createdAt",
	] as const;
	if (required.some((field) => typeof value[field] !== "string")) return null;
	const credentialSource = value.credentialSource ?? "stored";
	if (!["stored", "proxy"].includes(String(credentialSource))) return null;
	const aihClient = coerceAihClient(value.aihClient);
	// A stored profile that holds only an API key (the retired X-API-Key
	// login) is dropped; one that also has its own M2M client loses the key.
	if (credentialSource === "stored" && !aihClient) return null;
	if (
		!Array.isArray(value.scopes) ||
		value.scopes.some((v) => typeof v !== "string")
	) {
		return null;
	}
	const sessions: Record<string, StoredExternalAgentSession> = {};
	if (isRecord(value.sessions)) {
		for (const [sessionKey, candidate] of Object.entries(value.sessions)) {
			const session = coerceSession(candidate);
			if (!session || sessionKey !== session.externalSessionKey) continue;
			sessions[sessionKey] = session;
		}
	}
	return {
		organizationId: value.organizationId as string,
		...(Array.isArray(value.organizationAliases) &&
		value.organizationAliases.every((v) => typeof v === "string")
			? { organizationAliases: value.organizationAliases as string[] }
			: {}),
		principalId: value.principalId as string,
		key: value.key as string,
		displayName: value.displayName as string,
		...(value.credentialSource
			? { credentialSource: credentialSource as "stored" | "proxy" }
			: {}),
		...(credentialSource === "stored" && aihClient ? { aihClient } : {}),
		scopes: value.scopes as string[],
		mcpUrl: value.mcpUrl as string,
		createdAt: value.createdAt as string,
		...(typeof value.displayNameConfirmedAt === "string"
			? { displayNameConfirmedAt: value.displayNameConfirmedAt }
			: {}),
		sessions,
	};
}

function readStore(options?: ExternalAgentStoreOptions): ExternalAgentStore {
	const path = externalAgentStorePath(options);
	if (!existsSync(path)) return { version: 1, workspaces: {} };
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		if (
			!isRecord(parsed) ||
			(parsed.version !== 1 && parsed.version !== 2) ||
			!isRecord(parsed.workspaces)
		) {
			throw new Error("invalid store shape");
		}
		const workspaces: Record<string, StoredExternalAgentProfile> = {};
		for (const [workspace, candidate] of Object.entries(parsed.workspaces)) {
			const profile = coerceProfile(candidate);
			if (profile) workspaces[workspace] = profile;
		}
		const bootstrapApprovals: Record<string, PendingBootstrapApproval> = {};
		if (isRecord(parsed.bootstrapApprovals))
			for (const [slot, value] of Object.entries(parsed.bootstrapApprovals)) {
				if (
					!isRecord(value) ||
					typeof value.approvalRequestId !== "string" ||
					!value.approvalRequestId ||
					!isRecord(value.input) ||
					typeof value.requestedAt !== "string"
				)
					continue;
				if (workspaces[slot]) continue;
				bootstrapApprovals[slot] = {
					approvalRequestId: value.approvalRequestId,
					input: value.input,
					requestedAt: value.requestedAt,
				};
			}
		const profileAliases: Record<string, string> = {};
		if (isRecord(parsed.profileAliases))
			for (const [alias, target] of Object.entries(parsed.profileAliases))
				if (typeof target === "string" && workspaces[target])
					profileAliases[alias] = target;
		if (typeof parsed.minimumCliVersion === "string")
			requireSessionStoreVersion(parsed.minimumCliVersion);
		return {
			version: parsed.version,
			workspaces,
			bootstrapApprovals,
			profileAliases,
			...(typeof parsed.minimumCliVersion === "string"
				? { minimumCliVersion: parsed.minimumCliVersion }
				: {}),
		};
	} catch (error) {
		if (error instanceof MinimumCliVersionError) throw error;
		const code = (error as NodeJS.ErrnoException).code;
		if (code === "EACCES" || code === "EPERM")
			throw new Error(
				`[tedix] Access denied reading ${path}. Sandboxed lanes cannot read the host credential store; use the lane credential the dispatcher provides (${LANE_AGENT_STORE_ENV}).`,
			);
		throw new Error(
			"[tedix] external-agents.json is corrupt or unreadable; repair or remove it before using external-agent auth.",
		);
	}
}

function storeLock(options?: ExternalAgentStoreOptions): string {
	return join(resolveStoreDir(options), "locks", "external-agent-store");
}

function writeStore(
	store: ExternalAgentStore,
	options?: ExternalAgentStoreOptions,
): void {
	const dir = resolveStoreDir(options);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	const path = externalAgentStorePath(options);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(store), {
			mode: 0o600,
			flag: "wx",
		});
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

function mutateStore<T>(
	options: ExternalAgentStoreOptions | undefined,
	operation: (store: ExternalAgentStore) => T,
): T {
	return withFileLockSync(storeLock(options), () => {
		const store = readStore(options);
		pruneIdleSessions(store, options);
		// Legacy companion cleanup runs here, under the store lock older CLIs
		// used for that file, so renewals never wait on it.
		try {
			pruneCompanionCredentials(options);
		} catch {
			console.warn(
				"[tedix] Legacy credential cleanup failed; run tedix agent migrate-store after upgrading all runners. Session authentication is unaffected.",
			);
		}
		const result = operation(store);
		writeStore(store, options);
		return result;
	});
}

/**
 * A session record nobody opened or renewed for this long is dropped, with its
 * cached credential. Every runner rewrites the whole store under one lock, so
 * an unbounded session list slows every exchange on the machine. Starting the
 * same Agent-Session key again (`tedix agent start`) reopens it.
 */
export const SESSION_IDLE_RETENTION_MS = 12 * 60 * 60 * 1000;

function pruneIdleSessions(
	store: ExternalAgentStore,
	options?: ExternalAgentStoreOptions,
): void {
	const cutoff = Date.now() - SESSION_IDLE_RETENTION_MS;
	for (const [slot, profile] of Object.entries(store.workspaces))
		for (const [key, session] of Object.entries(profile.sessions)) {
			const started = Date.parse(session.startedAt);
			// An unparseable timestamp is kept rather than guessed.
			if (Number.isNaN(started)) continue;
			const opened = Math.max(started, Date.parse(session.openedAt ?? "") || 0);
			if (opened >= cutoff) continue;
			const path = credentialPath(
				slot,
				credentialBinding(profile, session),
				options,
			);
			let renewed = 0;
			try {
				renewed = statSync(path).mtimeMs;
			} catch {}
			if (renewed >= cutoff) continue;
			rmSync(path, { force: true });
			delete profile.sessions[key];
		}
}

/** Serialize issuance before reading a workspace profile. The store lock stays
 * short and separate so unrelated workspace calls can continue during network I/O. */
export async function withExternalAgentStartLock<T>(
	workspace: string,
	operation: () => Promise<T>,
	options?: ExternalAgentStoreOptions & { waitMs?: number },
): Promise<T> {
	const key = createHash("sha256").update(workspace).digest("hex");
	const lock = beginFileLock(
		join(resolveStoreDir(options), "locks", `external-agent-start-${key}`),
	);
	const deadline = Date.now() + (options?.waitMs ?? 60_000);
	try {
		while (!lock.ready()) {
			if (Date.now() >= deadline)
				throw new Error(
					"Another agent start is using this workspace. Retry after it finishes; no credentials were issued by this waiting command.",
				);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return await operation();
	} finally {
		lock.release();
	}
}

function sameProfileIdentity(
	a: StoredExternalAgentProfile,
	b: StoredExternalAgentProfile,
): boolean {
	return (
		[
			"organizationId",
			"principalId",
			"key",
			"credentialSource",
			"mcpUrl",
		].every(
			(key) =>
				a[key as keyof StoredExternalAgentProfile] ===
				b[key as keyof StoredExternalAgentProfile],
		) &&
		a.aihClient?.clientId === b.aihClient?.clientId &&
		a.aihClient?.clientSecret === b.aihClient?.clientSecret &&
		[...a.scopes].sort().join("\0") === [...b.scopes].sort().join("\0")
	);
}

function assertProfileIdentity(
	current: StoredExternalAgentProfile | undefined,
	profile: StoredExternalAgentProfile,
): void {
	if (current && !sameProfileIdentity(current, profile))
		throw new Error(
			"The external-agent workspace profile changed concurrently; the existing principal and sessions were preserved. Inspect tedix agent status before retrying.",
		);
}

/** Harness family a principal key or harness names: `codex-gtm-1` and `codex-desktop` are both codex. */
export function harnessFamily(name: string): string | undefined {
	return /^(codex|claude|devin|opencode|cursor|t3)(?:[-_:]|$)/i
		.exec(name)?.[1]
		?.toLowerCase();
}

/** Whether a principal key may act for a session key: never across harness families. */
export function principalServesSession(
	principalKey: string,
	sessionKey: string | undefined,
): boolean {
	const family = sessionKey?.includes(":")
		? harnessFamily(sessionKey)
		: undefined;
	const owner = harnessFamily(principalKey);
	return !family || !owner || owner === family;
}

export function storedSessionByKey(
	profile: StoredExternalAgentProfile,
	key: string,
): StoredExternalAgentSession | undefined {
	if (!Object.hasOwn(profile.sessions, key)) return undefined;
	const session = profile.sessions[key];
	return session?.externalSessionKey === key ? session : undefined;
}

/**
 * Store slot holding the principal a harness session acts as on a workspace.
 *
 * A machine principal (`local-<user>-<host>`) serves every harness. A legacy
 * principal named for one harness (`codex-gtm-…`) serves only that family, so
 * another harness gets its own principal in a `<workspace>#<family>` slot
 * instead of borrowing it, even for a session an older CLI stored there.
 *
 * A lane store holds only the slot its dispatcher copied, so a harness slot
 * with no shared profile beside it is still that harness's slot.
 */
function slotServesSession(
	slot: string,
	principalKey: string,
	aliases: Record<string, string> | undefined,
	sessionKey: string | undefined,
): boolean {
	if (!principalServesSession(principalKey, sessionKey)) return false;
	const family = sessionKey?.includes(":")
		? harnessFamily(sessionKey)
		: undefined;
	if (!family) return true;
	const slotFamily =
		profileSlotFamily(slot) ??
		Object.entries(aliases ?? {})
			.find(([, target]) => target === slot)?.[0]
			?.split("@")[0]
			?.split("#")[1];
	return !slotFamily || slotFamily === family;
}

export function externalAgentProfileSlot(
	workspace: string,
	sessionKey?: string,
	options?: ExternalAgentStoreOptions & { principalKey?: string },
): string {
	const store = readStore(options);
	const { organization } = resolveCliSelectors({
		workspace,
		organization: options?.organization,
	});
	const principals = Object.entries(store.workspaces).filter(
		([slot, profile]) =>
			slot.startsWith(`${workspace}@principal-`) &&
			slotServesSession(slot, profile.key, store.profileAliases, sessionKey) &&
			(!organization || profileNamesOrganization(profile, organization)),
	);
	const matching = Object.entries(store.workspaces).filter(
		([slot, profile]) =>
			profileSlotWorkspace(slot) === workspace &&
			slotServesSession(slot, profile.key, store.profileAliases, sessionKey) &&
			(!organization || profileNamesOrganization(profile, organization)) &&
			sessionKey &&
			storedSessionByKey(profile, sessionKey),
	);
	const exact = matching.filter(
		([, profile]) =>
			sessionKey &&
			storedSessionByKey(profile, sessionKey)?.externalSessionKey ===
				sessionKey,
	);
	const recorded = exact.length ? exact : matching;
	if (recorded.length > 1) {
		const selected = recorded.filter(
			([, profile]) => profile.key === options?.principalKey,
		);
		if (selected.length === 1) return selected[0]![0];
		throw new Error(
			"Agent-Session has ambiguous principal bindings; existing identities were preserved.",
		);
	}
	if (recorded.length === 1) return recorded[0]![0];
	const shared = store.workspaces[workspace];
	if (
		principals.length === 1 &&
		(!shared ||
			!principalServesSession(shared.key, sessionKey) ||
			(organization && !profileNamesOrganization(shared, organization)))
	)
		return principals[0]![0];
	const workspaces = { ...store.workspaces };
	for (const [alias, target] of Object.entries(store.profileAliases ?? {}))
		workspaces[alias] = workspaces[target]!;
	const family = sessionKey?.includes(":")
		? harnessFamily(sessionKey)
		: undefined;
	let slot = workspace;
	if (family) {
		const shared = workspaces[workspace];
		const own = `${workspace}#${family}`;
		if (!shared) slot = workspaces[own] ? own : workspace;
		else if (!principalServesSession(shared.key, sessionKey)) slot = own;
	}
	let selected = organizationProfileSlot(slot, workspaces, organization);
	if (slot !== workspace && organization && !workspaces[selected]) {
		// The harness has no profile for this organization. A principal enrolled
		// for it under the shared slot is used when it serves this session.
		const serves = (name: string) =>
			workspaces[name] &&
			profileNamesOrganization(workspaces[name], organization) &&
			principalServesSession(workspaces[name].key, sessionKey);
		const shared = organizationProfileSlot(workspace, workspaces, organization);
		const own = Object.keys(workspaces).find(
			(name) => name.startsWith(`${slot}@`) && serves(name),
		);
		if (own) selected = own;
		else if (serves(shared)) selected = shared;
	}
	return store.profileAliases?.[selected] ?? selected;
}

/**
 * A principal belongs to one organization, so one login that reaches several
 * organizations keeps one principal per organization: the first in the
 * workspace's own slot, each other one beside it as `<slot>@<organization>`.
 * The target is the command's `--organization`, else TEDIX_ORGANIZATION; with
 * neither, the workspace's own slot is used as before.
 */
function organizationProfileSlot(
	slot: string,
	workspaces: ExternalAgentStore["workspaces"],
	target?: string,
): string {
	const profile = workspaces[slot];
	// Only a profile whose names are known can be told apart from the target;
	// an older profile without them is checked against the server on start.
	if (
		!target ||
		!profile?.organizationAliases?.length ||
		profileNamesOrganization(profile, target)
	)
		return slot;
	const aside = `${slot}@${target}`;
	if (workspaces[aside]) return aside;
	// The same organization stored under another of its names (id or slug).
	for (const [name, other] of Object.entries(workspaces))
		if (name.startsWith(`${slot}@`) && profileNamesOrganization(other, target))
			return name;
	return aside;
}

export function profileNamesOrganization(
	profile: Pick<
		StoredExternalAgentProfile,
		"organizationId" | "organizationAliases"
	>,
	organization: string,
): boolean {
	return (
		organization === profile.organizationId ||
		(profile.organizationAliases ?? []).includes(organization)
	);
}

/** The workspace a profile slot belongs to: `connect#claude@org_x` is `connect`. */
export function profileSlotWorkspace(slot: string): string {
	return slot.split(/[#@]/)[0]!;
}

/** The harness family a slot is named for: `connect#claude@org_x` is `claude`. */
export function profileSlotFamily(slot: string): string | undefined {
	return slot.split("@")[0]!.split("#")[1];
}

/**
 * The key a session acts under. An older CLI stored some sessions under a
 * shared principal named for another harness, and the server binds a key to
 * its principal for good, so such a session gets a successor key of its own
 * for its own principal: the same harness and a UUID derived from the old key,
 * so it stays stable and remains a valid `Agent-Session` trailer. Every other
 * key is returned as is.
 */
export function ownHarnessSessionKey(
	sessionKey: string,
	options?: ExternalAgentStoreOptions,
): string {
	const family = sessionKey.includes(":")
		? harnessFamily(sessionKey)
		: undefined;
	if (!family) return sessionKey;
	const borrowed = Object.entries(readStore(options).workspaces).some(
		([slot, profile]) =>
			!slot.includes("#") &&
			storedSessionByKey(profile, sessionKey) &&
			!principalServesSession(profile.key, sessionKey),
	);
	if (!borrowed) return sessionKey;
	const hex = createHash("sha256")
		.update(`successor\0${sessionKey}`)
		.digest("hex");
	const variant = ((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16);
	const uuid = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
	return `${sessionKey.slice(0, sessionKey.indexOf(":"))}:${uuid}`;
}

export function readBootstrapApproval(
	slot: string,
	options?: ExternalAgentStoreOptions,
): PendingBootstrapApproval | null {
	return readStore(options).bootstrapApprovals?.[slot] ?? null;
}

export function writeBootstrapApproval(
	slot: string,
	approval: PendingBootstrapApproval,
	options?: ExternalAgentStoreOptions,
): void {
	mutateStore(options, (store) => {
		store.bootstrapApprovals = {
			...store.bootstrapApprovals,
			[slot]: approval,
		};
	});
}

export function clearBootstrapApproval(
	slot: string,
	options?: ExternalAgentStoreOptions,
): void {
	mutateStore(options, (store) => {
		if (!store.bootstrapApprovals?.[slot]) return;
		delete store.bootstrapApprovals[slot];
	});
}

export function readExternalAgentProfile(
	workspace: string,
	options?: ExternalAgentStoreOptions,
): StoredExternalAgentProfile | null {
	const store = readStore(options);
	return (
		store.workspaces[store.profileAliases?.[workspace] ?? workspace] ?? null
	);
}

export function writeExternalAgentProfile(
	workspace: string,
	profile: StoredExternalAgentProfile,
	options?: ExternalAgentStoreOptions,
): void {
	mutateStore(options, (store) => {
		workspace = store.profileAliases?.[workspace] ?? workspace;
		if (store.minimumCliVersion && profileSlotFamily(workspace)) {
			const target = `${profileSlotWorkspace(workspace)}@principal-${profile.principalId}`;
			(store.profileAliases ??= {})[workspace] = target;
			workspace = target;
		}
		const current = store.workspaces[workspace];
		assertProfileIdentity(current, profile);
		store.workspaces[workspace] = {
			...profile,
			sessions: { ...current?.sessions, ...profile.sessions },
		};
	});
}

/** Commit only the issued session; never replay a stale snapshot of peer sessions. */
export function writeExternalAgentSession(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): StoredExternalAgentProfile {
	return mutateStore(options, (store) => {
		workspace = store.profileAliases?.[workspace] ?? workspace;
		const current = store.workspaces[workspace];
		if (!current)
			throw new Error(
				"External-agent profile disappeared during session issuance; inspect agent status before retrying.",
			);
		assertProfileIdentity(current, profile);
		const sessions = {
			...current.sessions,
			[session.externalSessionKey]: {
				...session,
				openedAt: new Date().toISOString(),
			},
		};
		const updated = {
			...current,
			sessions,
		};
		store.workspaces[workspace] = updated;
		return updated;
	});
}

/**
 * Every workspace whose stored profile records this Agent-Session.
 *
 * Sessions are nested per workspace, so the same key can legitimately exist
 * under several. `sessionWorkspaceDrift` uses this to tell "the shared
 * workspace selection moved underneath me" apart from "this session genuinely
 * belongs to the workspace I resolved".
 *
 * Matching mirrors `findStoredSession`: an exact key, or — for a bare id with
 * no harness prefix — a unique suffix match. Diverging from it would let the
 * guard disagree with the resolution it is meant to protect.
 */
export function externalAgentSessionWorkspaces(
	externalSessionKey: string,
	options?: ExternalAgentStoreOptions,
): string[] {
	const key = externalSessionKey.trim();
	if (!key) return [];
	const bare = !key.includes(":");
	const found: string[] = [];
	for (const [workspace, profile] of Object.entries(
		readStore(options).workspaces,
	)) {
		const match =
			storedSessionByKey(profile, key) ||
			(bare &&
				Object.values(profile.sessions).some(
					(session) => session.externalSessionKey.split(":").at(-1) === key,
				));
		// A harness or organization slot (`connect#claude@org_x`) belongs to its workspace.
		const name = profileSlotWorkspace(workspace);
		if (match && !found.includes(name)) found.push(name);
	}
	return found;
}

export function removeExternalAgentSession(
	workspace: string,
	externalSessionKey: string,
	options?: ExternalAgentStoreOptions,
): void {
	mutateStore(options, (store) => {
		workspace = store.profileAliases?.[workspace] ?? workspace;
		const profile = store.workspaces[workspace];
		const session = profile && storedSessionByKey(profile, externalSessionKey);
		if (!profile || !session) return;
		rmSync(
			credentialPath(workspace, credentialBinding(profile, session), options),
			{ force: true },
		);
		delete profile.sessions[externalSessionKey];
	});
}

/**
 * Forget the cached MCP credential for a workspace after the gateway rejected
 * it, so the next request runs a fresh exchange for the same session.
 */
export function discardExternalAgentCredential(
	workspace: string,
	options?: ExternalAgentStoreOptions,
	externalSessionKey?: string,
): void {
	mutateStore(options, (store) => {
		workspace = store.profileAliases?.[workspace] ?? workspace;
		const profile = store.workspaces[workspace];
		const session =
			externalSessionKey && profile
				? storedSessionByKey(profile, externalSessionKey)
				: undefined;
		if (profile && session)
			rmSync(
				credentialPath(workspace, credentialBinding(profile, session), options),
				{ force: true },
			);
		else {
			const dir = dirname(credentialPath(workspace, "unused", options));
			rmSync(dir, { recursive: true, force: true });
		}
	});
}

/**
 * Hold only this credential binding during network I/O; other sessions stay
 * independent. A waiter returns whatever `adopt` finds, such as a credential
 * the holder cached, instead of waiting for the lock. The operation may pass
 * `hold` an exchange that outlives it; the lock stays held until it settles.
 */
export async function withExternalAgentCredentialLock<T>(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	deadline: number,
	operation: (hold: (pending: Promise<unknown>) => void) => Promise<T>,
	adopt?: () => T | undefined,
): Promise<T> {
	const key = createHash("sha256")
		.update(JSON.stringify([workspace, credentialBinding(profile, session)]))
		.digest("hex");
	const lock = beginFileLock(
		join(resolveStoreDir(), "locks", `external-agent-exchange-${key}`),
	);
	let held: Promise<unknown> | undefined;
	let adoptAt = 0;
	try {
		while (!lock.ready()) {
			const now = Date.now();
			if (adopt && (now >= adoptAt || now >= deadline)) {
				adoptAt = now + 250;
				const adopted = adopt();
				if (adopted !== undefined) return adopted;
			}
			if (now >= deadline)
				throw new Error(
					"Timed out waiting for this session's credential exchange; retry shortly. No credentials were issued by this waiting command.",
				);
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		return await operation((pending) => {
			held = pending.catch(() => {});
		});
	} finally {
		if (held) void held.finally(() => lock.release());
		else lock.release();
	}
}

// Credential secrets stay outside profile/session objects exposed by status commands.
function credentialBinding(
	profile: StoredExternalAgentProfile,
	{ openedAt: _openedAt, ...session }: StoredExternalAgentSession,
): string {
	return createHash("sha256")
		.update(
			JSON.stringify([
				profile.organizationId,
				profile.principalId,
				// Retired apiKeyId and rawApiKey slots stay so existing credential
				// cache bindings keep their names.
				"",
				null,
				profile.aihClient?.clientId,
				profile.aihClient?.clientSecret,
				profile.credentialSource ?? "stored",
				profile.mcpUrl,
				[...profile.scopes].sort(),
				session,
			]),
		)
		.digest("hex");
}

export function readExternalAgentCredential(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): string | undefined {
	const cached = readExternalAgentCredentialEntry(
		workspace,
		profile,
		session,
		options,
	);
	return cached && cached.expiresAt > Date.now()
		? cached.accessToken
		: undefined;
}

/** A cached credential the gateway still honors, possibly past its `expiresAt` renewal point. */
export function readExternalAgentCredentialEntry(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): CachedAgentCredential | undefined {
	const store = readStore(options);
	workspace = store.profileAliases?.[workspace] ?? workspace;
	const binding = credentialBinding(profile, session);
	const cached = readCredential(workspace, binding, options);
	const current = store.workspaces[workspace];
	const currentSession =
		current && storedSessionByKey(current, session.externalSessionKey);
	return cached &&
		current &&
		currentSession &&
		credentialBinding(current, currentSession) ===
			credentialBinding(profile, session) &&
		credentialUsableUntil(cached) > Date.now() &&
		cached.binding === credentialBinding(profile, session)
		? cached
		: undefined;
}

/** When this session's stored credential stopped being usable, even if long past. */
export function readExternalAgentCredentialUsableUntil(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	options?: ExternalAgentStoreOptions,
): number | undefined {
	const store = readStore(options);
	workspace = store.profileAliases?.[workspace] ?? workspace;
	const cached = readStoredCredential(
		workspace,
		credentialBinding(profile, session),
		options,
	);
	return cached && credentialUsableUntil(cached);
}

const LANE_RENEWAL_ATTEMPT_FILE = "lane-renewal-attempted-at";

/**
 * The dispatcher records each renewal it starts for a lane, even one that
 * fails, so the lane can tell a renewal delayed by a slow exchange from a
 * run the dispatcher stopped.
 */
export function markLaneRenewalAttempt(storeDir: string, at = Date.now()) {
	mkdirSync(storeDir, { recursive: true, mode: 0o700 });
	const path = join(storeDir, LANE_RENEWAL_ATTEMPT_FILE);
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, String(at), { mode: 0o600, flag: "wx" });
		renameSync(temp, path);
	} finally {
		rmSync(temp, { force: true });
	}
}

export function readLaneRenewalAttemptAt(
	options?: ExternalAgentStoreOptions,
): number | undefined {
	try {
		const at = Number(
			readFileSync(
				join(resolveStoreDir(options), LANE_RENEWAL_ATTEMPT_FILE),
				"utf8",
			),
		);
		return Number.isFinite(at) && at > 0 ? at : undefined;
	} catch {
		return undefined;
	}
}

export function writeExternalAgentCredential(
	workspace: string,
	profile: StoredExternalAgentProfile,
	session: StoredExternalAgentSession,
	accessToken: string,
	expiresAt: number,
	options?: ExternalAgentStoreOptions & { validUntil?: number },
): void {
	// Renewal never takes the shared store lock: the credential lives in its own
	// file named by its binding, and readers check that binding against the
	// current profile and session, so a concurrent profile change leaves this
	// file unused rather than wrong.
	const store = readStore(options);
	workspace = store.profileAliases?.[workspace] ?? workspace;
	const current = store.workspaces[workspace];
	const currentSession =
		current && storedSessionByKey(current, session.externalSessionKey);
	const binding = credentialBinding(profile, session);
	// Do not cache against a profile or session changed during the exchange.
	if (
		!current ||
		!currentSession ||
		credentialBinding(current, currentSession) !== binding
	)
		return;
	const validUntil = options?.validUntil;
	writeCredential(
		workspace,
		{
			binding,
			accessToken,
			expiresAt,
			...(validUntil === undefined ? {} : { validUntil }),
		},
		options,
	);
}

/** Run only after every runner has installed the compatible reader. No enrollment
 * secrets or session keys change, and legacy tokens are allowed to expire. */
export function migrateExternalAgentStore(
	options?: ExternalAgentStoreOptions,
): { companionCredentials: number; harnessFamilySlots: number } {
	if (!options?.configDir) {
		if (!IS_STANDALONE_BUILD)
			throw new Error(
				"Use the released, installed CLI to migrate the host store; source checkouts cannot migrate it.",
			);
		requireSessionStoreVersion();
	}
	return mutateStore(options, (store) => {
		store.profileAliases ??= {};
		for (const [slot, profile] of Object.entries(store.workspaces)) {
			if (!profileSlotFamily(slot)) continue;
			const target = `${profileSlotWorkspace(slot)}@principal-${profile.principalId}`;
			const existing = store.workspaces[target];
			assertProfileIdentity(existing, profile);
			store.workspaces[target] = {
				...profile,
				sessions: { ...existing?.sessions, ...profile.sessions },
			};
			store.profileAliases[slot] = target;
			delete store.workspaces[slot];
		}
		store.version = 2;
		store.minimumCliVersion = options?.configDir
			? CLI_VERSION
			: MINIMUM_SESSION_STORE_CLI_VERSION;
		return {
			companionCredentials: pruneCompanionCredentials(options),
			harnessFamilySlots: Object.keys(store.workspaces).filter(
				profileSlotFamily,
			).length,
		};
	});
}
