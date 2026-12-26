import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

/**
 * A maintainer checkout points at the private rules kept outside this
 * repository: `TEDIX_PRIVATE_SCAN_RULES`, else the local, uncommitted
 * `git config tedix.privateScanRules <path>`. Configured rules are required,
 * so a moved or missing file fails the scan instead of silently passing.
 */
export function configuredPrivateRulesPath(
	environment: NodeJS.ProcessEnv = process.env,
	gitConfig: () => string = () =>
		spawnSync("git", ["config", "--get", "tedix.privateScanRules"], {
			cwd: import.meta.dirname,
			encoding: "utf8",
		}).stdout?.trim() ?? "",
): string | undefined {
	const configured =
		environment.TEDIX_PRIVATE_SCAN_RULES?.trim() || gitConfig();
	return configured ? resolve(configured) : undefined;
}
