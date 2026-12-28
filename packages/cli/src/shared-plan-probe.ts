import { createHash, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { withFileLock } from "./local-file-lock";
import { configDir } from "./supervise-runtime";

/** Only share native samples. Routing, host quota and run receipts stay lane-local. */
export async function sharedPlanProbe<T>(
	source: string,
	env: NodeJS.ProcessEnv,
	read: () => Promise<T | undefined>,
): Promise<T | undefined> {
	const profile = Object.keys(env)
		.filter((key) =>
			/^(HOME$|XDG_|CODEX_HOME$|OPENAI_|OPENCODE_|ANTIGRAVITY_|AGY_)/.test(key),
		)
		.sort()
		.map((key) => [key, env[key]]);
	const key = createHash("sha256")
		.update(JSON.stringify([source, profile]))
		.digest("hex");
	const path = join(configDir(env), "plan-probes", key);
	return withFileLock(
		path + ".lock",
		async () => {
			try {
				const cached = JSON.parse(await readFile(path, "utf8"));
				const age = Date.now() - cached.at;
				if (age >= 0 && age < 60000) return cached.value as T | undefined;
			} catch {
				/* Missing or incomplete samples need a new probe. */
			}
			const at = Date.now();
			const value = await read();
			// Cache unavailable readings too, so a signed-out provider isn't started by every lane.
			const temp = path + "." + randomUUID();
			try {
				await writeFile(temp, JSON.stringify({ at, value }), {
					mode: 0o600,
					flag: "wx",
				});
				await rename(temp, path);
			} catch {
				await rm(temp, { force: true }).catch(() => {});
			}
			return value;
		},
		"plan probe",
	).catch(() => undefined);
}
