import { spawnSync } from "node:child_process";
import { join } from "node:path";

const args = process.argv.slice(2);
const appRoot = join(import.meta.dir, "..");
const run = (script: string, args: string[] = []) =>
	spawnSync("bun", ["run", script, ...args], {
		cwd: appRoot,
		stdio: "inherit",
	}).status ?? 1;

// Target workerd tests directly with test:workerd. With no filter, run both lanes.
const status = run("test:unit", args);
process.exit(status === 0 && args.length === 0 ? run("test:workerd") : status);
