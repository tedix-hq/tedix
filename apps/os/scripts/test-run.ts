import { join } from "node:path";

const cwd = join(import.meta.dir, "..");
// A name filter becomes the files it matches, so only their suites run.
const testPaths = [...new Bun.Glob("src/**/*.test.{ts,tsx}").scanSync({ cwd })];
const args = process.argv.slice(2).flatMap((arg) => {
	const matches = arg.startsWith("-")
		? []
		: testPaths.filter((path) => path.includes(arg));
	return matches.length > 0 ? matches : [arg];
});
const testFiles = args.filter(
	(arg) => !arg.startsWith("-") && /\.test\.tsx?$/.test(arg),
);

if (testFiles.length === 0) {
	run("test:unit", []);
	// A name filter can match no workerd file; the whole unit suite still ran.
	const filtered = args.some((arg) => !arg.startsWith("-"));
	run("test:workerd", filtered ? [...args, "--passWithNoTests"] : args);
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
