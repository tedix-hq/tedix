import { createHash, randomUUID } from "node:crypto";
import {
	existsSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CLI_VERSION } from "./shared";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { credentialDirectory } from "./credential-store";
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

export function coerceAihClient(value: unknown): StoredAihClient | null {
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

export function credentialUsableUntil(
	credential: CachedAgentCredential,
): number {
	return Math.max(credential.expiresAt, credential.validUntil ?? 0);
}

export const MINIMUM_SESSION_STORE_CLI_VERSION = "0.41.4";

export class MinimumCliVersionError extends Error {}

export function requireSessionStoreVersion(
	minimum = MINIMUM_SESSION_STORE_CLI_VERSION,
): void {
	if (!Bun.semver.satisfies(CLI_VERSION, `>=${minimum}`))
		throw new MinimumCliVersionError(
			`Session credential store requires Tedix CLI ${minimum} or newer; installed version is ${CLI_VERSION}. Upgrade and restart every runner before migrating.`,
		);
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

export interface ExternalAgentStore {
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

export function resolveStoreDir(options?: ExternalAgentStoreOptions): string {
	return (
		options?.configDir ??
		(process.env[LANE_AGENT_STORE_ENV]?.trim() || undefined) ??
		process.env.TEDIX_CONFIG_DIR ??
		join(options?.homeDir ?? homedir(), ".tedix")
	);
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
