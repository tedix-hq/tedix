import { spawn } from "node:child_process";
import { acquireCredentialLock } from "./credential-lock";
import {
	readWorkspaceCredentials,
	type WorkspaceCredential,
} from "./credential-store";
import type { WorkspaceOAuthProvider } from "./oauth-provider";
import { selfCommand } from "./shared";
import { refreshStoredSession } from "./stored-session-refresh";
import {
	isSessionRefreshOutcome,
	sessionNeedsRefresh,
	type SessionRefreshOutcome,
} from "./stored-session-state";

/** Marks the `auth renew` process that only hands the renewer to launchd. */
export const RENEWAL_HANDOFF_ENV = "TEDIX_RENEWAL_HANDOFF";
export const RENEWAL_REJECTED_TOKEN_ENV = "TEDIX_RENEWAL_REJECTED_TOKEN_HASH";

/**
 * Start the real `auth renew` in its own process group and return, so this
 * process can exit and leave the renewer without a parent to be killed
 * through. It inherits stdout and stderr, so the caller of
 * renewStoredSession still reads the outcome when the renewer finishes.
 */
export function handOffRenewal(workspace: string): void {
	const [command, prefix] = selfCommand();
	const { [RENEWAL_HANDOFF_ENV]: _handoff, ...env } = process.env;
	const renewer = spawn(
		command,
		[...prefix, "auth", "renew", "--workspace", workspace],
		{ detached: true, stdio: ["ignore", "inherit", "inherit"], env },
	);
	renewer.once("error", () => {});
	renewer.unref();
}

/** Covers the renewer's lock wait, its bounded request and process start. */
const DETACHED_RENEWAL_WAIT_MS = 105_000;

/**
 * Renew in a detached `tedix auth renew` process, then adopt its result from
 * disk. Hosts and hooks kill CLI process groups on deadlines (hook reads send
 * SIGKILL 100 ms after SIGTERM). A process killed after the authorization
 * server rotated the refresh token but before it saved the new one loses the
 * only valid token; the next renewal presents the superseded one and the whole
 * family is invalidated for every session on the machine. That is what logged
 * out the night shift on 2026-10-13: a prompt-context hook was cancelled while
 * renewing. The lock already serialises renewals; the renewer's own process
 * group is what lets the rotation survive the caller.
 *
 * A process group is not enough on its own: Claude Code kills a timed-out
 * hook's descendants by parent PID, whatever their group. The child started
 * here is only a handoff (see handOffRenewal): it starts the real renewer and
 * exits at once, which hands the renewer to launchd first. No shell is
 * involved, so the command path and workspace stay plain arguments.
 *
 * An `uncertain` line ends the wait at once: the renewer reports a timeout and
 * then keeps running to save a late reply.
 */
export async function renewStoredSession(
	provider: WorkspaceOAuthProvider,
	options: {
		workspace?: string;
		command?: [string, string[]];
		waitMs?: number;
		rejectedTokenHash?: string;
		expectedCredential?: WorkspaceCredential;
	} = {},
): Promise<SessionRefreshOutcome> {
	const workspace = options.workspace ?? provider.workspace;
	if (!workspace) return refreshStoredSession(provider, options);
	const loadCredential = () => {
		const stored = readWorkspaceCredentials(workspace);
		const expected = options.expectedCredential;
		// A long-running MCP connection must not adopt a different sign-in
		// saved under the same workspace name.
		if (
			expected &&
			(stored?.loginId !== expected.loginId ||
				stored?.mcpUrl !== expected.mcpUrl ||
				stored?.org !== expected.org)
		)
			return null;
		provider.reloadCredential(stored ?? undefined);
		return stored;
	};
	let stored = loadCredential();
	if (!stored) return "unavailable";
	if (stored.oauthRefreshInvalidated) return "invalidated";
	if (stored.oauthRefreshPending) {
		// Pending can belong to a live sibling. Wait for its save before deciding
		// the rotation was lost; do not launch another renewer just to read a fence.
		const lock = await acquireCredentialLock(workspace);
		if (!lock) return "failed";
		try {
			stored = loadCredential();
			if (!stored) return "unavailable";
			if (stored.oauthRefreshInvalidated) return "invalidated";
			if (stored.oauthRefreshPending) return "uncertain";
		} finally {
			lock.release();
		}
	}
	if (!sessionNeedsRefresh(stored, undefined, options.rejectedTokenHash))
		return "not-needed";
	const [command, prefix] = options.command ?? selfCommand();
	const windows = process.platform === "win32";
	const child = spawn(
		command,
		[...prefix, "auth", "renew", "--workspace", workspace],
		{
			detached: !windows,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				[RENEWAL_REJECTED_TOKEN_ENV]: options.rejectedTokenHash ?? "",
				...(windows ? {} : { [RENEWAL_HANDOFF_ENV]: "1" }),
				TEDIX_RENEWAL_CALLER: [
					process.pid,
					...process.argv
						.slice(2)
						.filter((arg) => !arg.startsWith("-"))
						.slice(0, 3)
						.map((arg) => arg.slice(0, 32)),
				].join(" "),
			},
		},
	);
	let stdout = "";
	let stderr = "";
	child.stderr.on("data", (chunk: Buffer) => {
		stderr += chunk;
	});
	const exited = await new Promise<boolean>((resolve) => {
		const timer = setTimeout(
			() => resolve(false),
			options.waitMs ?? DETACHED_RENEWAL_WAIT_MS,
		);
		child.once("error", () => {
			clearTimeout(timer);
			resolve(false);
		});
		const done = () => {
			clearTimeout(timer);
			resolve(true);
		};
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk;
			if (stdout === "uncertain\n") done();
		});
		child.once("close", done);
	});
	// A renewer that outlives the wait keeps running and saves its result.
	child.unref();
	child.stdout.destroy();
	child.stderr.destroy();
	if (stderr) process.stderr.write(stderr);
	const outcome = stdout.trim();
	if (!exited || !isSessionRefreshOutcome(outcome)) return "failed";
	if (
		(outcome === "refreshed" || outcome === "not-needed") &&
		!loadCredential()
	)
		return "unavailable";
	return outcome;
}
