import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
	credentialDirectory,
	readWorkspaceCredentials,
} from "./credential-store";
import { withFileLock } from "./local-file-lock";

/** Concurrent dispatchers may join a read, but a completed read never
 * substitutes for the next poll. Include the model list and login in the key. */
export async function shareRunnerPolicyRead<T>(
	scope: string[],
	args: string[],
	env: NodeJS.ProcessEnv,
	read: () => Promise<T>,
): Promise<T> {
	const index = scope.indexOf("--workspace");
	const workspace = scope[index + 1];
	if (
		index < 0 ||
		!workspace ||
		!scope.includes("--organization") ||
		env.TEDIX_EXTERNAL_AGENT ||
		env.TEDIX_AGENT_SESSION ||
		env.TEDIX_MCP_BEARER_TOKEN ||
		env.TEDIX_MCP_API_KEY
	)
		return read();
	const opts = { configDir: env.TEDIX_CONFIG_DIR };
	const profile = readWorkspaceCredentials(workspace, opts);
	if (!profile?.oauthTokens) return read();
	const hash = (value: unknown) =>
		createHash("sha256").update(JSON.stringify(value)).digest("hex");
	const key = hash([profile, scope, args]);
	const path = join(
		credentialDirectory(opts),
		"runner-policy-reads",
		hash([scope, args]),
	);
	const requested = Date.now();
	let entered = false;
	try {
		return await withFileLock(
			path + ".lock",
			async () => {
				entered = true;
				try {
					const reply = JSON.parse(await readFile(path, "utf8"));
					if (
						reply.key === key &&
						reply.finished > requested &&
						reply.finished <= Date.now()
					)
						return reply.value as T;
				} catch {
					/* First read or an interrupted write. */
				}
				const value = await read();
				const finished = Date.now();
				const temporary = path + "." + randomUUID();
				try {
					await writeFile(temporary, JSON.stringify({ key, finished, value }), {
						mode: 0o600,
						flag: "wx",
					});
					await rename(temporary, path);
				} catch {
					await rm(temporary, { force: true }).catch(() => {});
				}
				return value;
			},
			"runner policy",
		);
	} catch (error) {
		if (entered) throw error;
		// Local coordination is optional. A failed gateway call is never retried here.
		return read();
	}
}
