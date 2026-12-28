import { spawnSync } from "node:child_process";
import { darwinZombie } from "./process-facts-darwin";
import { linuxZombie } from "./process-facts-linux";

/** Signal zero also succeeds for a zombie. Only positive evidence of exit
 * releases a runner or lock; denied and incomplete probes still block. */
export function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
	if (process.platform === "linux") return !linuxZombie(pid);
	if (process.platform !== "darwin") return true;
	const zombie = darwinZombie(pid);
	if (zombie !== undefined) return !zombie;
	// macOS can omit zombies from proc_pidinfo altogether.
	const result = spawnSync("/bin/ps", ["-p", String(pid), "-o", "state="], {
		encoding: "utf8",
		timeout: 2000,
	});
	return result.status !== 0 || !result.stdout.trim().startsWith("Z");
}
