import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	RUNNER_RECORDS_DIR,
	readChildRecordFile,
} from "./supervise-runner-records";
import { alive, configDir } from "./supervise-runtime";

/** Storage migration must wait while a previous supervisor's runners are alive. */
export function hasRetainedRunners(env: NodeJS.ProcessEnv): boolean {
	const directory = join(configDir(env), ...RUNNER_RECORDS_DIR);
	if (!existsSync(directory)) return false;
	return readdirSync(directory).some((file) => {
		if (!file.endsWith(".json")) return false;
		const { pid } = readChildRecordFile(join(directory, file));
		return pid !== undefined && pid > 1 && alive(pid);
	});
}
