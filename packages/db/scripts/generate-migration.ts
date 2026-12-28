import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
	DrizzleKitCommandError,
	exitForDrizzleKitError,
	requireNoChanges,
	runDrizzleKit,
} from "./drizzle-kit-command";
import { assertClosedD1History } from "./migration-integrity";

const dbRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const repoRoot = path.resolve(dbRoot, "../..");

function runStep(label: string, args: string[], cwd: string): void {
	const result = spawnSync(process.execPath, args, { cwd, encoding: "utf8" });
	if (result.status !== 0)
		throw new DrizzleKitCommandError(
			`${label} failed:\n${result.stderr || result.stdout || result.error?.message}`,
		);
}

function namedArg(argv: string[], flag: string): string[] {
	const index = argv.findIndex(
		(arg) => arg === flag || arg.startsWith(`${flag}=`),
	);
	if (index === -1) return [];
	const arg = argv[index]!;
	return arg.startsWith(`${flag}=`)
		? [`${flag}=${arg.slice(flag.length + 1)}`]
		: [flag, argv[index + 1] ?? ""];
}

/**
 * Writes the drizzle-pg migration from the authored `src/schema-pg/tables`,
 * then the core-copy bundle and the API's required-migration manifest that
 * Ship applies before the Workers go live (1 Dec outage, Work 30cd7514).
 * `--custom` writes an empty migration for a reviewed data change.
 */
export function generatePostgresMigration(argv: string[]): void {
	const custom = argv.includes("--custom");
	const response = runDrizzleKit([
		"generate",
		"--config",
		"drizzle-pg.config.ts",
		...namedArg(argv, "--name"),
		...namedArg(argv, "--hints"),
		...(custom ? ["--custom"] : []),
	]);
	if (response.status === "missing_hints" || response.status === "error")
		throw new DrizzleKitCommandError(
			`Postgres migration generation needs attention:\n${JSON.stringify(response, null, 2)}`,
			2,
		);
	const coreCopy = path.join(repoRoot, "apps/core-copy");
	runStep(
		"core-copy migrations bundle",
		["run", "generate:migrations"],
		coreCopy,
	);
	const changed = [
		"apps/api/src/core-schema-migrations.generated.ts",
		"apps/core-copy/src/migrations.generated.ts",
		...(response.status === "ok" && response.migration_path
			? [
					path.relative(
						repoRoot,
						path.join(
							dbRoot,
							path.dirname(response.migration_path),
							"snapshot.json",
						),
					),
				]
			: []),
	];
	runStep("format", ["run", "format", ...changed], repoRoot);
	console.log(
		response.status === "ok"
			? `Postgres: generated ${response.migration_path}${custom ? " (custom: write the data change)" : ""}; core-copy bundle and API manifest updated. Review the SQL; Ship applies it before the Workers go live.`
			: "Postgres: schema-pg matches drizzle-pg; no Postgres migration needed.",
	);
}

function checkPostgresSnapshot(): void {
	requireNoChanges(
		runDrizzleKit([
			"generate",
			"--config",
			"drizzle-pg.config.ts",
			"--explain",
		]),
		"Postgres schema snapshot check",
	);
	console.log("Postgres schema matches the drizzle-pg snapshot");
}

if (
	import.meta.main ||
	(process.argv[1] &&
		path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
) {
	try {
		const argv = process.argv.slice(2);
		if (argv.includes("--check")) {
			checkPostgresSnapshot();
			const count = assertClosedD1History();
			console.log(`The closed D1 history is unchanged (${count} migrations)`);
		} else generatePostgresMigration(argv);
	} catch (error) {
		exitForDrizzleKitError(error);
	}
}
