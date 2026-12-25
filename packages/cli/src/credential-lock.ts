import { createHash } from "node:crypto";
import { join } from "node:path";
import { credentialDirectory } from "./credential-store";
import {
	beginFileLock,
	fileLockOwnerPid,
	type LocalFileLock,
} from "./local-file-lock";

export type CredentialLock = LocalFileLock;
export const CREDENTIAL_LOCK_WAIT_MS = 30_000;

export function credentialLockPath(
	workspace: string,
	configDir?: string,
): string {
	return join(
		credentialDirectory({ configDir }),
		"locks",
		`${createHash("sha256").update(workspace).digest("hex")}.refresh`,
	);
}

function lateReplyLockPath(workspace: string, configDir?: string): string {
	return credentialLockPath(`late-reply:${workspace}`, configDir);
}

/** Marks this process as still listening for a renewal reply after its deadline. */
export function holdLateReply(workspace: string): CredentialLock {
	return beginFileLock(lateReplyLockPath(workspace));
}

/**
 * Whether a live renewer may still save a reply that missed its deadline. While
 * it can, a pending fence is not yet a lost login. Check this before reading
 * the credential: the renewer saves first and stops listening second.
 */
export function awaitingLateReply(
	workspace: string,
	configDir?: string,
): boolean {
	return (
		fileLockOwnerPid(lateReplyLockPath(workspace, configDir)) !== undefined
	);
}

/** Timeout never grants authority: callers must not renew without a lock. */
export async function acquireCredentialLock(
	workspace: string,
	options: {
		configDir?: string;
		waitMs?: number;
		pollMs?: number;
		sleep?: (ms: number) => Promise<void>;
	} = {},
): Promise<CredentialLock | null> {
	const lock = beginFileLock(credentialLockPath(workspace, options.configDir));
	const deadline = Date.now() + (options.waitMs ?? CREDENTIAL_LOCK_WAIT_MS);
	const sleep =
		options.sleep ??
		((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
	try {
		for (;;) {
			if (lock.ready()) return lock;
			if (Date.now() >= deadline) {
				lock.release();
				return null;
			}
			await sleep(options.pollMs ?? 50);
		}
	} catch (error) {
		lock.release();
		throw error;
	}
}
