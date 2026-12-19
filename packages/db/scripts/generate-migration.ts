import { spawnSync } from "node:child_process";
import {
	existsSync,
	readFileSync,
	readdirSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	NULL_SHA,
	parsePushRanges,
	pushesToCanonicalRepo,
} from "../../../scripts/ci/push-range-selection.mjs";
import {
	DrizzleKitCommandError,
	exitForDrizzleKitError,
	requireNoChanges,
	runDrizzleKit,
	type DrizzleKitResponse,
} from "./drizzle-kit-command";
import { assertMigrationOrder } from "./migration-history";
import {
	parseMigrationIntegrityManifest,
	syncMigrationIntegrity,
} from "./migration-integrity";

const migrationDirectory = "packages/db/drizzle";

function git(args: string[], cwd = process.cwd()): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
	});
	if (result.status !== 0)
		throw new Error(
			`git ${args.join(" ")}: ${result.stderr || result.error?.message}`,
		);
	return result.stdout.trim();
}

function gitOk(args: string[], cwd: string): boolean {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
	});
	return result.status === 0;
}

function canonicalMain(repoRoot: string): string {
	const remotes = git(["remote"], repoRoot).split("\n");
	for (const remote of remotes) {
		if (pushesToCanonicalRepo(git(["remote", "get-url", remote], repoRoot))) {
			return git(
				["rev-parse", "--verify", `refs/remotes/${remote}/main^{commit}`],
				repoRoot,
			);
		}
	}
	throw new Error(
		"Cannot find canonical tedix-hq/tedix remote main; fetch it before checking or restamping migrations.",
	);
}

function migrationNamesAt(repoRoot: string, revision: string): string[] {
	if (revision === NULL_SHA) return [];
	// Without --full-tree, ls-tree limits output to the caller's subdirectory,
	// so a run from packages/db would see no published migrations.
	return git(
		[
			"ls-tree",
			"--full-tree",
			"--name-only",
			`${revision}:${migrationDirectory}`,
		],
		repoRoot,
	)
		.split("\n")
		.filter((name) => /^\d{14}_[^/]+$/.test(name))
		.map((name) => `${name}/migration.sql`)
		.sort();
}

function checkMigrationPushOrder(argv: string[]): void {
	const root = git(["rev-parse", "--show-toplevel"]);
	const main = canonicalMain(root);
	const canonical = new Set(migrationNamesAt(root, main));
	const ranges = parsePushRanges(argv);
	if (!ranges.length) ranges.push({ base: main, head: "HEAD" });
	for (const { base, head } of ranges) {
		const before = migrationNamesAt(root, base);
		const after = migrationNamesAt(root, head);
		const beforeNames = new Set(before);
		const afterNames = new Set(after);
		if (
			base !== NULL_SHA &&
			gitOk(["merge-base", "--is-ancestor", base, head], root)
		) {
			const removedPublished = before.filter(
				(name) => !afterNames.has(name) && canonical.has(name),
			);
			if (removedPublished.length) {
				throw new Error(
					`${removedPublished.join(", ")}: migration(s) already on canonical main were renamed or removed. Published migrations are append-only; restore the canonical name and add a new migration instead.`,
				);
			}
		}
		const added = after.filter((name) => !beforeNames.has(name));
		// The hook's base can be a branch or a new ref. Neither may hide a
		// migration already landed on canonical main.
		assertMigrationOrder(added, [...new Set([...canonical, ...before])].sort());
	}
	console.log(
		"Migration timestamps sort strictly after canonical main and the push base",
	);
}

function restampMigration(name: string): void {
	if (!/^\d{14}_[a-zA-Z0-9_-]+$/.test(name))
		throw new Error("Expected a migration directory name");
	const root = git(["rev-parse", "--show-toplevel"]);
	const main = canonicalMain(root);
	if (git(["status", "--porcelain"], root))
		throw new Error(
			"Restamp requires a clean worktree; commit your changes first.",
		);
	git(["merge-base", "--is-ancestor", main, "HEAD"], root);
	if (git(["rev-list", "--count", `${main}..HEAD`], root) !== "1") {
		throw new Error(
			"Restamp amends only a single unpublished commit. Squash your unpublished commits, then retry; published commits are never amended.",
		);
	}
	const recorded = migrationNamesAt(root, main);
	if (recorded.includes(`${name}/migration.sql`))
		throw new Error(
			`${name}: already on canonical main; applied history cannot be restamped`,
		);
	const directory = path.join(root, migrationDirectory);
	const names = readdirSync(directory)
		.filter((entry) => /^\d{14}_[^/]+$/.test(entry))
		.sort();
	if (!names.includes(name)) throw new Error(`${name}: migration not found`);
	const published = new Set(recorded.map((entry) => entry.split("/")[0]));
	const drafts = names.filter((entry) => !published.has(entry));
	const suffix = drafts.slice(drafts.indexOf(name));
	const manifestPath = path.join(root, "packages/db/migration-integrity.json");
	const manifest = parseMigrationIntegrityManifest(
		readFileSync(manifestPath, "utf8"),
	);
	// Verify the remote prefix before replacing any locally recorded names.
	const remoteManifest = git(
		["show", `${main}:packages/db/migration-integrity.json`],
		root,
	);
	const history = parseMigrationIntegrityManifest(remoteManifest);
	for (const entry of history.migrations) {
		if (
			!manifest.migrations.some(
				(local) => local.name === entry.name && local.sha256 === entry.sha256,
			)
		)
			throw new Error(`${entry.name}: canonical ledger entry changed`);
	}
	const previous = names.filter((entry) => !suffix.includes(entry)).at(-1);
	const after = previous
		? new Date(
				`${previous.slice(0, 4)}-${previous.slice(4, 6)}-${previous.slice(6, 8)}T${previous.slice(8, 10)}:${previous.slice(10, 12)}:${previous.slice(12, 14)}Z`,
			).getTime() + 1000
		: 0;
	let timestamp = Math.max(Math.floor(Date.now() / 1000) * 1000, after);
	const moves = suffix.map((oldName) => {
		const stamp = new Date(timestamp)
			.toISOString()
			.replace(/\D/g, "")
			.slice(0, 14);
		timestamp += 1000;
		return { oldName, newName: `${stamp}${oldName.slice(14)}` };
	});
	for (const { oldName, newName } of moves) {
		if (newName !== oldName && existsSync(path.join(directory, newName)))
			throw new Error(`${newName}: destination already exists`);
	}
	for (const { oldName, newName } of moves) {
		if (oldName !== newName)
			renameSync(path.join(directory, oldName), path.join(directory, newName));
		for (const entry of manifest.migrations) {
			if (entry.name === `${oldName}/migration.sql`)
				entry.name = `${newName}/migration.sql`;
		}
	}
	manifest.migrations.sort((a, b) => a.name.localeCompare(b.name));
	writeFileSync(manifestPath, `${JSON.stringify(manifest, null, "\t")}\n`);
	git(
		["add", "--", migrationDirectory, "packages/db/migration-integrity.json"],
		root,
	);
	git(["commit", "--amend", "--no-edit"], root);
	console.log(
		`Restamped ${moves.map(({ oldName, newName }) => `${oldName} -> ${newName}`).join(", ")}. Retry bun run push.`,
	);
}

export function finishMigrationGeneration(
	response: DrizzleKitResponse,
	mode: "check" | "generate",
	sync: typeof syncMigrationIntegrity = syncMigrationIntegrity,
): string[] {
	if (mode === "check") {
		requireNoChanges(response, "Drizzle schema snapshot check");
		return sync("check").migrations.map(({ name }) => name);
	}

	if (response.status === "missing_hints") {
		throw new DrizzleKitCommandError(
			`Migration generation needs hints:\n${JSON.stringify(response.unresolved, null, 2)}`,
			2,
		);
	}
	if (response.status === "error") {
		throw new DrizzleKitCommandError(
			`Migration generation failed (${response.error.code}):\n${JSON.stringify(response.error, null, 2)}`,
		);
	}
	if (response.status === "ok" && !response.migration_path) {
		throw new DrizzleKitCommandError(
			"Migration generation returned ok without a migration_path",
		);
	}

	return sync("draft").migrations.map(({ name }) => name);
}

export function generateSqliteMigration(argv: string[]): string[] | null {
	const check = argv.includes("--check");
	const drizzleArgs = argv.filter((arg) => arg !== "--check");
	if (
		drizzleArgs.some((arg) => arg === "--explain" || arg.startsWith("--output"))
	) {
		throw new DrizzleKitCommandError(
			"Use --check for dry runs; output mode is fixed to machine-readable JSON",
		);
	}

	// Validate recorded history before Drizzle can create any draft files.
	if (!check) syncMigrationIntegrity("draft");
	const response = runDrizzleKit([
		"generate",
		...drizzleArgs,
		...(check ? ["--explain"] : []),
	]);
	const files = finishMigrationGeneration(
		response,
		check ? "check" : "generate",
	);

	if (check) {
		console.log(
			`Drizzle schema snapshot is current; migration integrity matches (${files.length} migration(s))`,
		);
	} else if (response.status === "no_changes") {
		console.log(
			`No Drizzle schema changes; recorded history verified (${files.length} migration(s)). Pending drafts remain unrecorded; review them before bun scripts/migration-integrity.ts --write`,
		);
	} else {
		console.log(
			`Generated unrecorded draft ${response.migration_path}; review SQL and snapshot, then run bun scripts/migration-integrity.ts --write`,
		);
	}
	return check ? null : drizzleArgs;
}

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
 * The shared D1 schema still has consumers (D1 fixtures, the shared D1 apply)
 * until Work 6e276c7e retires them. A change to `src/schema` keeps its D1
 * migration; `--d1-hints` answers D1 rename questions. Custom migrations are
 * Postgres data changes and have no D1 counterpart.
 */
function sharedD1Args(argv: string[]): string[] {
	const d1Hints = namedArg(argv, "--d1-hints");
	return [
		...namedArg(argv, "--name"),
		...(d1Hints.length
			? ["--hints", d1Hints.at(-1)!.replace(/^--d1-hints=/, "")]
			: []),
	];
}

/**
 * Writes the drizzle-pg migration from the authored `src/schema-pg` tables,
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
	runStep("core-copy plan", ["run", "generate:plan"], coreCopy);
	const changed = [
		"apps/api/src/core-schema-migrations.generated.ts",
		"apps/core-copy/src/migrations.generated.ts",
		"apps/core-copy/src/plan.generated.ts",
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
		if (argv.includes("--check-order")) checkMigrationPushOrder(argv);
		else if (argv[0] === "--restamp") restampMigration(argv[1] ?? "");
		else if (argv.includes("--check")) {
			checkPostgresSnapshot();
			generateSqliteMigration(["--check"]);
		} else {
			generatePostgresMigration(argv);
			if (!argv.includes("--custom"))
				generateSqliteMigration(sharedD1Args(argv));
		}
	} catch (error) {
		exitForDrizzleKitError(error);
	}
}
