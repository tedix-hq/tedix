import { randomUUID } from "node:crypto";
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
import { join } from "node:path";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { withFileLockSync } from "./local-file-lock";
import {
	coerceAihClient,
	type ExternalAgentStore,
	type ExternalAgentStoreOptions,
	LANE_AGENT_STORE_ENV,
	MinimumCliVersionError,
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
} from "./external-agent-credentials-store";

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

export function readStore(
	options?: ExternalAgentStoreOptions,
): ExternalAgentStore {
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

export function mutateStore<T>(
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
