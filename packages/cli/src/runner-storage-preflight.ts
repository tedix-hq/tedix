import { dirname, join, resolve } from "node:path";
import { runRetention } from "./lane-retention";
import { readRetentionConfig, tedixConfigDir } from "./lane-retention-config";

export async function preflightRunnerStorage(
	directory: string,
	env: NodeJS.ProcessEnv,
	freeDiskBytes: (path: string) => number,
) {
	const configDir = tedixConfigDir(env);
	if (dirname(resolve(directory)) !== resolve(join(configDir, "dispatchers")))
		return;
	if (
		freeDiskBytes(directory) >=
		readRetentionConfig(env, configDir).freeDiskLowBytes
	)
		return;
	return runRetention({
		env,
		configDir,
		freeDiskBytes,
		mode: "preflight",
		deadline: Date.now() + 12_000,
	});
}
