import { alive } from "./process-alive";
import { existsSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import {
	RUNNER_RECORDS_DIR,
	readChildRecordFile,
} from "./supervise-runner-records";
import { configDir } from "./supervise-runtime";

/** Whether a recorded runner is alive, from this or a previous supervisor, that `counts` accepts. */
export function hasRetainedRunners(
	env: NodeJS.ProcessEnv,
	counts: (key: string, pid: number) => boolean = () => true,
): boolean {
	const directory = join(configDir(env), ...RUNNER_RECORDS_DIR);
	if (!existsSync(directory)) return false;
	return readdirSync(directory).some((file) => {
		if (!file.endsWith(".json")) return false;
		const { pid } = readChildRecordFile(join(directory, file));
		return (
			pid !== undefined &&
			pid > 1 &&
			alive(pid) &&
			counts(basename(file, ".json"), pid)
		);
	});
}
