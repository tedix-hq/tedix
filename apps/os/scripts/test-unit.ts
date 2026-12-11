import { join } from "node:path";
import { isPrimaryTestShard } from "../../../scripts/ci/test-shard";

const args = process.argv.slice(2);
const cwd = join(import.meta.dir, "..");

const focused = args.some(
	(arg) => !arg.startsWith("-") && /\.test\.tsx?$/.test(arg),
);
if (!focused && isPrimaryTestShard(args)) {
	for (const check of ["doc:check", "sheet:check", "slides:check"]) {
		const result = Bun.spawnSync(["bun", "run", check], {
			cwd,
			stdout: "inherit",
			stderr: "inherit",
		});
		if (result.exitCode !== 0) process.exit(result.exitCode);
	}
}

const result = Bun.spawnSync(
	[join(cwd, "node_modules", ".bin", "vitest"), "run", ...args],
	{
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	},
);
process.exit(result.exitCode);
