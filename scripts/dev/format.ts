import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";

const args = process.argv.slice(2);
const stdio = {
	stdin: "inherit",
	stdout: "inherit",
	stderr: "inherit",
} as const;
const formatter = Bun.spawn(["vp", "fmt", ...args], stdio);
const formatExitCode = await formatter.exited;
if (formatExitCode !== 0) process.exit(formatExitCode);

const { values, positionals } = parseArgs({
	args,
	allowPositionals: true,
	strict: false,
	options: {
		check: { type: "boolean" },
		"list-different": { type: "boolean" },
		"stdin-filepath": { type: "string" },
		help: { type: "boolean", short: "h" },
		"ignore-path": { type: "string" },
		threads: { type: "string" },
	},
});
if (
	values.check ||
	values["list-different"] ||
	values["stdin-filepath"] ||
	values.help
)
	process.exit(0);

const toolDir = resolve(import.meta.dir, "../../apps/mcp/src/mcp");
const toolSources = new Bun.Glob(
	"{aggregate-tedis*,aggregate-tedi-catalog-source,home-surface-tools,home-surface-*-tools}.ts",
);
const includes = positionals.filter((path) => !path.startsWith("!"));
const includePatterns = (includes.length ? includes : ["."]).map(
	(path) => new Bun.Glob(resolve(path)),
);
const excludePatterns = positionals
	.filter((path) => path.startsWith("!"))
	.map((path) => new Bun.Glob(resolve(path.slice(1))));

function matchesPathOrParent(file: string, patterns: Bun.Glob[]) {
	for (let path = file; path !== dirname(path); path = dirname(path)) {
		if (patterns.some((pattern) => pattern.match(path))) return true;
	}
	return false;
}

for (const file of toolSources.scanSync({ cwd: toolDir, absolute: true })) {
	if (
		!matchesPathOrParent(file, includePatterns) ||
		matchesPathOrParent(file, excludePatterns)
	)
		continue;
	const generator = Bun.spawn(
		[
			process.execPath,
			resolve(import.meta.dir, "../mcp/generate-aggregate-tedi-catalog.ts"),
		],
		stdio,
	);
	const generatorExitCode = await generator.exited;
	if (generatorExitCode !== 0) process.exit(generatorExitCode);

	// Keep the generated JSON in the same format as the tracked snapshot.
	const catalog = resolve(toolDir, "aggregate-tedi-catalog.generated.json");
	process.exit(await Bun.spawn(["vp", "fmt", catalog], stdio).exited);
}
