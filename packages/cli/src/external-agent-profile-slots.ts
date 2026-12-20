import { rmSync } from "node:fs";
import { resolveCliSelectors } from "./organization-target";
import { savedDefaultOrganization } from "./agent-context-store";
import {
	type ExternalAgentStoreOptions,
	type PendingBootstrapApproval,
	resolveStoreDir,
	type StoredExternalAgentProfile,
	type StoredExternalAgentSession,
} from "./external-agent-store";
import {
	credentialBinding,
	credentialPath,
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
		a.aihClient?.resource === b.aihClient?.resource &&
		a.aihClient?.tokenUrl === b.aihClient?.tokenUrl &&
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

export function findStoredSession(
	profile: StoredExternalAgentProfile,
	key: string,
) {
	const exact = storedSessionByKey(profile, key);
	if (exact) return exact;
	const bare = process.env.TEDIX_AGENT_SESSION?.trim();
	if (!bare || bare.includes(":") || key.split(":").at(-1) !== bare)
		return undefined;
	const matches = Object.values(profile.sessions).filter(
		(session) => session.externalSessionKey.split(":").at(-1) === bare,
	);
	if (matches.length > 1)
		throw new Error(
			`Agent-Session "${bare}" is ambiguous across stored harnesses. Set TEDIX_AGENT_SESSION to the full <harness>:<id> key.`,
		);
	return matches[0];
}

function workspaceProfiles(
	workspace: string,
	options?: ExternalAgentStoreOptions,
) {
	return Object.entries(readStore(options).workspaces).filter(
		([slot]) => profileSlotWorkspace(slot) === workspace,
	);
}

export function externalAgentProfileSlot(
	workspace: string,
	sessionKey?: string,
	options?: ExternalAgentStoreOptions & { principalKey?: string },
): string {
	const { organization } = resolveCliSelectors({
		workspace,
		organization: options?.organization,
	});
	const entries = workspaceProfiles(workspace, options);
	const base = entries.find(([slot]) => slot === workspace)?.[1];
	const target =
		organization ??
		savedDefaultOrganization(workspace, {
			configDir: resolveStoreDir(options),
		}) ??
		base?.organizationId;
	const organizationId = storedOrganizationId(entries, target);
	const candidates = entries.filter(
		([, profile]) =>
			profile.organizationId === organizationId &&
			principalServesSession(profile.key, sessionKey),
	);
	const recorded = candidates.filter(
		([, profile]) => sessionKey && findStoredSession(profile, sessionKey),
	);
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
	const family = sessionKey && harnessFamily(sessionKey);
	const harness = sessionKey?.match(/^([^:]+):/)?.[1];
	const dedicated = candidates.filter(([, profile]) => {
		if (family) return harnessFamily(profile.key) === family;
		// Harnesses such as Tedi can have registrations under a principal
		// whose name belongs to a different harness.
		return (
			harness !== undefined &&
			Object.entries(profile.sessions).some(
				([key, session]) =>
					session.harness === harness &&
					session.externalSessionKey === key &&
					key.startsWith(`${harness}:`),
			)
		);
	});
	const matching = dedicated.length ? dedicated : candidates;
	const repaired = matching.find(
		([name, p]) =>
			family && name === repairSlot(workspace, p.organizationId, family),
	);
	if (repaired) return repaired[0];
	const first = matching[0];
	if (first) {
		if (matching.some(([, p]) => !sameProfileIdentity(first[1], p)))
			throw new Error(
				`Conflicting external-agent enrollments in "${workspace}": ${matching.map(([name]) => name).join(", ")}. Use agent repair with the organization, harness and explicit scopes. Existing sessions were preserved.`,
			);
		return first[0];
	}
	const slot =
		!base || !target || base.organizationId === organizationId
			? workspace
			: `${workspace}@${target}`;
	const available = entries.some(([name]) => name === slot)
		? `${slot}@machine`
		: slot;
	if (entries.some(([name]) => name === available))
		throw new Error(
			"Conflicting external-agent enrollments; agent repair can enroll a new principal for this harness.",
		);
	return available;
}

function repairSlot(workspace: string, orgId: string, family: string): string {
	return `${workspace}@repair-${encodeURIComponent(orgId)}@${family}`;
}

/** Repair uses a separate enrollment in the same workspace. Never replace credentials behind a running session. */
export function externalAgentRepairTarget(
	workspace: string,
	organization?: string,
	harness?: string,
) {
	const family = harness && harnessFamily(harness);
	if (!organization || !family)
		throw new Error(
			"agent repair requires --organization and --agent-harness.",
		);
	const profiles = workspaceProfiles(workspace);
	const organizationId = storedOrganizationId(profiles, organization);
	if (!organizationId)
		throw new Error(
			"agent repair requires a verified stored organization; specify its ID.",
		);
	return {
		slot: repairSlot(workspace, organizationId, family),
		organizationId,
		family,
	};
}

function storedOrganizationId(
	entries: [string, StoredExternalAgentProfile][],
	target?: string,
) {
	const ids = new Set(
		entries
			.filter(
				([, p]) =>
					!target ||
					p.organizationId === target ||
					p.organizationAliases?.includes(target),
			)
			.map(([, p]) => p.organizationId),
	);
	if (ids.size > 1)
		throw new Error(
			"Ambiguous enrollment organization; select its verified ID with --organization.",
		);
	return [...ids][0];
}

export function profileNamesOrganization(
	profile: Pick<
		StoredExternalAgentProfile,
		"organizationId" | "organizationAliases"
	>,
	organization: string,
	workspace?: string,
): boolean {
	return (
		organization === profile.organizationId ||
		(profile.organizationAliases ?? []).includes(organization) ||
		(workspace !== undefined &&
			storedOrganizationId(workspaceProfiles(workspace), organization) ===
				profile.organizationId)
	);
}

/** The workspace a profile slot belongs to: `connect@org_x` is `connect`. */
export function profileSlotWorkspace(slot: string): string {
	return slot.split("@")[0]!;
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
	return store.workspaces[workspace] ?? null;
}

export function writeExternalAgentProfile(
	workspace: string,
	profile: StoredExternalAgentProfile,
	options?: ExternalAgentStoreOptions,
): void {
	mutateStore(options, (store) => {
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
