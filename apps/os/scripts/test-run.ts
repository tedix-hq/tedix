import { join } from "node:path";

const args = process.argv.slice(2);
const cwd = join(import.meta.dir, "..");
const testFiles = args.filter(
	(arg) => !arg.startsWith("-") && /\.test\.tsx?$/.test(arg),
);

if (testFiles.length === 0) {
	run("test:unit", []);
	run("test:workerd", args);
} else {
	for (const [suite, worker] of [
		["test:unit", false],
		["test:workerd", true],
	] as const) {
		const otherSuiteFiles = testFiles.filter(
			(file) => file.endsWith(".workerd.test.ts") !== worker,
		);
		if (otherSuiteFiles.length < testFiles.length) {
			run(
				suite,
				args.filter((arg) => !otherSuiteFiles.includes(arg)),
			);
		}
	}
}

function run(suite: string, args: string[]) {
	const result = Bun.spawnSync(["bun", "run", suite, ...args], {
		cwd,
		stdout: "inherit",
		stderr: "inherit",
	});
	if (result.exitCode !== 0) process.exit(result.exitCode);
}
