import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configDir, supervisorLog } from "./supervise-runtime";
import { installNewerRelease } from "./update-install";

/** How often the supervisor looks for a new stable CLI release. */
const CLI_UPDATE_INTERVAL_MS = 60 * 60_000;
const CLI_UPDATE_RETRY_MS = 5 * 60_000;

/**
 * Install the latest stable release each hour. An explicit `tedix update`
 * can install an urgent release immediately. Runners pause pickup and wait
 * for active runs. A launchd supervisor reloads onto the new binary, and one the
 * Tedix app started exits for the app to start it again.
 * Set TEDIX_AUTO_UPDATE=0 to turn this off.
 */
export function startCliUpdates(
	env: NodeJS.ProcessEnv,
	installed: () => void,
	update = installNewerRelease,
): () => void {
	if (env.TEDIX_AUTO_UPDATE === "0") return () => {};
	// A successful install restarts this process. Keep the next check due at
	// the same time even if the app restarts the supervisor in between.
	const stamp = join(configDir(env), "supervisor-update-check");
	let delay = 0;
	try {
		const age = Date.now() - Number(readFileSync(stamp, "utf8"));
		if (age >= 0 && age < CLI_UPDATE_INTERVAL_MS)
			delay = CLI_UPDATE_INTERVAL_MS - age;
	} catch {
		// First check, or no usable record of the previous check.
	}
	let stopped = false;
	let lastSkip = "";
	const check = async () => {
		let nextDelay = CLI_UPDATE_INTERVAL_MS;
		try {
			const result = await update();
			if (result.outcome !== "skipped") {
				try {
					writeFileSync(stamp, String(Date.now()), { mode: 0o600 });
				} catch (error) {
					supervisorLog(env, `update: could not save check time: ${error}`);
				}
			}
			if (result.outcome === "installed") {
				supervisorLog(
					env,
					`update: installed Tedix CLI ${result.version} (was ${result.previous})`,
				);
				installed();
			} else if (result.outcome === "skipped" && result.reason !== lastSkip) {
				lastSkip = result.reason;
				supervisorLog(env, `update: automatic updates off: ${result.reason}`);
			}
		} catch (error) {
			nextDelay = CLI_UPDATE_RETRY_MS;
			supervisorLog(
				env,
				`update: check failed: ${String(error instanceof Error ? error.message : error).slice(0, 2048)}. Retrying in ${nextDelay / 60_000} minutes.`,
			);
		} finally {
			if (!stopped) timer = setTimeout(check, nextDelay);
		}
	};
	let timer = setTimeout(check, delay);
	return () => {
		stopped = true;
		clearTimeout(timer);
	};
}
