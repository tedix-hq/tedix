import { spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { computer } from "./computer";
import { awaitingLateReply, credentialLockPath } from "./credential-lock";
import { readWorkspaceCredentials } from "./credential-store";
import { loginRecoveryKey } from "./login-recovery";
import { beginFileLock } from "./local-file-lock";
import { configDir, supervisorLog } from "./supervise-runtime";
import { readRunnerDuties } from "./supervise-runner-records";

/** A local macOS notification; false when macOS did not accept it. */
export function notifyMacOwner(title: string, message: string): boolean {
	if (process.platform !== "darwin") return false;
	return (
		spawnSync(
			"/usr/bin/osascript",
			[
				"-e",
				"on run argv\ndisplay notification (item 1 of argv) with title (item 2 of argv)\nend run",
				message,
				title,
			],
			{ timeout: 5_000, stdio: "ignore" },
		).status === 0
	);
}

/** Local notification still works after the gateway stops accepting the shared login. */
export function alertStrandedLogins(
	env: NodeJS.ProcessEnv,
	notify = (message: string) => notifyMacOwner("Tedix needs sign-in", message),
): number {
	if (env.TEDIX_DESKTOP_LOGIN_ALERTS === "1") return 0;
	const directory = configDir(env);
	let alerted = 0;
	const workspaces = new Set(
		readRunnerDuties(env)
			.filter((row) => row.enabled)
			.map((row) => row.workspace),
	);
	for (const workspace of workspaces) {
		const lock = beginFileLock(credentialLockPath(workspace, directory));
		try {
			// A live renewer owns the pending fence until it saves or releases its lock.
			if (!lock.ready() || awaitingLateReply(workspace, directory)) continue;
			const credential = readWorkspaceCredentials(workspace, {
				configDir: directory,
			});
			if (
				!credential ||
				(!credential.oauthRefreshPending && !credential.oauthRefreshInvalidated)
			)
				continue;
			const key = loginRecoveryKey(workspace, credential);
			const marker = join(directory, `login-alert-${key}.json`);
			if (existsSync(marker)) continue;
			const message = `Tedix can’t run tasks until you sign in again. Open Tedix on this ${computer} to reconnect.`;
			if (!notify(message)) continue;
			writeFileSync(marker, JSON.stringify({ at: new Date().toISOString() }), {
				mode: 0o600,
			});
			supervisorLog(
				env,
				`login-blocked ${workspace}: owner notified; refresh remains fenced`,
			);
			alerted++;
		} finally {
			lock.release();
		}
	}
	return alerted;
}
