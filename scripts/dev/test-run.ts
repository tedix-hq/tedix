/**
 * The root `test:run`. With no arguments it runs the whole script suite
 * (`test:scripts`). With test files it runs only those files under `bun test`
 * and exits with their result; options such as `-t <name>` go along.
 *
 * `test:run -- bun test <file>` is accepted too, because Work Item checks are
 * written that way.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

let args = process.argv.slice(2);
if (args[0] === "bun" && args[1] === "test") args = args.slice(2);

let command = ["run", "test:scripts"];
if (process.argv.length > 2) {
	const isTestFile = (arg: string) => /\.(test|spec)\.[cm]?[jt]sx?$/.test(arg);
	const files = args.filter(isTestFile);
	const missing = files.filter((file) => !existsSync(file));
	if (missing.length || !files.length) {
		console.error(
			missing.length
				? `test:run: no such test file: ${missing.join(", ")}`
				: "test:run: name at least one test file, or pass nothing to run the script suite",
		);
		process.exit(1);
	}
	// `bun test` treats a bare relative path as a substring filter, which can
	// match other files. An absolute path selects exactly that file.
	command = [
		"test",
		"--max-concurrency",
		"1",
		...args.map((arg) => (isTestFile(arg) ? resolve(arg) : arg)),
	];
}

const result = spawnSync(process.execPath, command, { stdio: "inherit" });
process.exit(result.status ?? 1);
