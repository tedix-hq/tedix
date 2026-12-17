import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { CLI_VERSION, IS_STANDALONE_BUILD } from "./shared";
import { resolveCliSelectors } from "./organization-target";
import { beginFileLock } from "./local-file-lock";
import {
	type CachedAgentCredential,
	credentialUsableUntil,
	type ExternalAgentStore,
	type ExternalAgentStoreOptions,
	MINIMUM_SESSION_STORE_CLI_VERSION,
	type PendingBootstrapApproval,
	requireSessionStoreVersion,
	resolveStoreDir,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";
import {
	credentialBinding,
	credentialPath,
	pruneCompanionCredentials,
	readCredential,
	readStoredCredential,
	writeCredential,
} from "./external-agent-credentials-store";
import { mutateStore, readStore } from "./external-agent-store-io";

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
		// A key that is no longer stored has no file of its own; keep the peers'.
		else if (externalSessionKey === undefined) {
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
