import { isHostSessionId } from "@tedix/api-contract/utils/host-session-id";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	credentialDirectory,
	type CredentialStoreOpts,
} from "./credential-store";
import {
	removeIdleFileLock,
	withFileLock,
	withFileLockSync,
} from "./local-file-lock";
import { looksLikeUuid } from "./shared";

export interface SessionScope {
	workspace: string;
	organization?: string;
	projectId?: string;
	workItemId?: string;
	heldUntil?: number;
	at: number;
}
const MAX_AGE = 2 * 60 * 60_000;
const PRUNE_EVERY = 10 * 60_000;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,255}$/;

/** An explicit harness selection wins; conflicting inherited host ids are ignored. */
export function scopeSession(env: NodeJS.ProcessEnv): string | undefined {
	const explicit =
		/^(?:codex|claude-code|cursor|antigravity|devin|opencode|t3|chatgpt):(.+)$/.exec(
			env.TEDIX_AGENT_SESSION ?? "",
		)?.[1];
	if (explicit)
		return isHostSessionId(explicit) ? explicit.toLowerCase() : undefined;
	const ids = [
		...new Set(
			[
				env.CODEX_THREAD_ID,
				env.CODEX_SESSION_ID,
				env.CLAUDE_CODE_SESSION_ID,
				env.DEVIN_SESSION_ID,
				env.CURSOR_TRACE_ID,
				env.ANTIGRAVITY_CONVERSATION_ID,
			]
				.filter(Boolean)
				.map((id) => id!.toLowerCase()),
		),
	];
	return ids.length === 1 && isHostSessionId(ids[0]!) ? ids[0] : undefined;
}
/** A read of another executor's Attempt must not become this chat's held Work. */
export function scopeFromWorkResult(
	value: unknown,
	session: string | undefined,
): Pick<SessionScope, "projectId" | "workItemId" | "heldUntil"> {
	if (!isRecord(value)) return {};
	const item = isRecord(value.workItem) ? value.workItem : {};
	const attempt = isRecord(value.attempt) ? value.attempt : value;
	const owned =
		session &&
		typeof attempt.externalSessionKey === "string" &&
		attempt.externalSessionKey.toLowerCase().endsWith(`:${session}`);
	const workItemId = attempt.workItemId ?? item.id;
	const expiry =
		typeof attempt.expiresAt === "string" ? Date.parse(attempt.expiresAt) : 0;
	return {
		...(looksLikeUuid(String(item.projectId))
			? { projectId: String(item.projectId) }
			: {}),
		...(owned && looksLikeUuid(String(workItemId))
			? {
					workItemId: String(workItemId),
					heldUntil:
						attempt.runtimeState === "running" && expiry > Date.now()
							? expiry
							: 0,
				}
			: {}),
	};
}

function path(session: string, options?: CredentialStoreOpts): string {
	return join(
		credentialDirectory(options),
		"session-scopes",
		`${createHash("sha256").update(session).digest("hex")}.json`,
	);
}
function parseSessionScopes(text: string, now: number): SessionScope[] {
	const rows: unknown = JSON.parse(text);
	if (!Array.isArray(rows)) return [];
	return rows
		.filter(
			(r): r is SessionScope =>
				r &&
				NAME.test(r.workspace) &&
				(r.organization === undefined || NAME.test(r.organization)) &&
				(r.projectId === undefined || looksLikeUuid(r.projectId)) &&
				(r.workItemId === undefined || looksLikeUuid(r.workItemId)) &&
				Number.isFinite(r.at) &&
				r.at <= now &&
				now - r.at <= MAX_AGE,
		)
		.sort((a, b) => b.at - a.at)
		.slice(0, 8);
}
export function readSessionScopes(
	session: string | undefined,
	options?: CredentialStoreOpts,
	now = Date.now(),
): SessionScope[] {
	if (!session || !isHostSessionId(session)) return [];
	try {
		return parseSessionScopes(
			readFileSync(path(session, options), "utf8"),
			now,
		);
	} catch {
		return [];
	}
}
/** Deletes scope files and idle lock folders past MAX_AGE, at most every 10 minutes. */
export function pruneSessionScopes(
	options?: CredentialStoreOpts,
	now = Date.now(),
): void {
	try {
		const root = credentialDirectory(options);
		const marker = join(root, "session-scopes-pruned");
		try {
			if (now - statSync(marker).mtimeMs < PRUNE_EVERY) return;
		} catch {
			/* Never pruned yet. */
		}
		writeFileSync(marker, "", { mode: 0o600 });
		const dir = join(root, "session-scopes");
		for (const name of readdirSync(dir)) {
			const entry = join(dir, name);
			try {
				const info = statSync(entry);
				if (now - info.mtimeMs <= MAX_AGE) continue;
				if (info.isDirectory()) {
					if (name.endsWith(".json.lock")) removeIdleFileLock(entry);
				} else if (name.endsWith(".json") || name.endsWith(".tmp")) {
					rmSync(entry, { force: true });
				}
			} catch {
				/* Another session changed it first. */
			}
		}
	} catch {
		/* Cleanup must never change command success. */
	}
}

function mergeSessionScope(
	rows: SessionScope[],
	input: Omit<SessionScope, "at">,
): SessionScope[] {
	const same = rows.find(
		(r) =>
			r.workspace === input.workspace && r.organization === input.organization,
	);
	const update =
		input.heldUntil === 0 &&
		same?.workItemId &&
		same.workItemId !== input.workItemId
			? { workspace: input.workspace, organization: input.organization }
			: input;
	return [
		{ ...same, ...update, at: Date.now() },
		...rows.filter((r) => r !== same),
	].slice(0, 8);
}
/** Successful user calls only: hook reads must never reinforce their own scope. */
export function recordSessionScope(
	input: Omit<SessionScope, "at">,
	env = process.env,
	options?: CredentialStoreOpts,
): void {
	const session = scopeSession(env);
	if (!session || env.TEDIX_HOOK_READ === "1") return;
	try {
		const dir = join(credentialDirectory(options), "session-scopes");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		const file = path(session, options);
		withFileLockSync(`${file}.lock`, () => {
			const next = mergeSessionScope(
				readSessionScopes(session, options),
				input,
			);
			const temporary = `${file}.${process.pid}.tmp`;
			writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
			renameSync(temporary, file);
		});
		removeIdleFileLock(`${file}.lock`);
		pruneSessionScopes(options);
	} catch {
		/* Correlation is optional; never change command success. */
	}
}

/**
 * recordSessionScope without blocking the event loop. The lease worker renews
 * every run's lease on one thread; a scope write stuck on a slow disk made
 * other runs miss their heartbeat deadlines. Never rejects.
 */
export async function recordSessionScopeAsync(
	input: Omit<SessionScope, "at" | "heldUntil"> & { heldUntil: number },
	env = process.env,
	options?: CredentialStoreOpts,
): Promise<void> {
	const session = scopeSession(env);
	if (!session || env.TEDIX_HOOK_READ === "1") return;
	const queuedAt = Date.now();
	try {
		const dir = join(credentialDirectory(options), "session-scopes");
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const file = path(session, options);
		await withFileLock(`${file}.lock`, async () => {
			let rows: SessionScope[] = [];
			try {
				rows = parseSessionScopes(await readFile(file, "utf8"), Date.now());
			} catch {
				// A missing or unreadable file starts a fresh scope list.
			}
			// A settlement or a new Attempt can update scope while this write waits.
			if (
				input.heldUntil <= Date.now() ||
				rows.some(
					(row) =>
						row.workspace === input.workspace &&
						row.organization === input.organization &&
						row.at >= queuedAt &&
						(row.workItemId !== input.workItemId || row.heldUntil === 0),
				)
			)
				return;
			const temporary = `${file}.${process.pid}.tmp`;
			await writeFile(
				temporary,
				JSON.stringify(mergeSessionScope(rows, input)),
				{ mode: 0o600 },
			);
			await rename(temporary, file);
		});
	} catch {
		/* Correlation is optional; never change command success. */
	}
}
