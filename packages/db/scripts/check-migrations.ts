import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkCascadeSafety } from "./migration-cascade-hazards";
import {
	APPLIED_BASELINE,
	assertMigrationOrder,
	assertSnapshotPerMigration,
	isAppliedHistory,
} from "./migration-history";
import {
	DISABLES_FOREIGN_KEYS,
	inspectMigration,
} from "./migration-sql-hazards";

const DB_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
);
const MIGRATIONS_DIR = path.join(DB_ROOT, "drizzle");

export function checkMigrations(
	directory = MIGRATIONS_DIR,
	options: { appliedBaseline?: string | null; manifestPath?: string } = {},
): string[] {
	const appliedBaseline =
		options.appliedBaseline === undefined
			? APPLIED_BASELINE
			: options.appliedBaseline;
	const files = readdirSync(directory, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `${entry.name}/migration.sql`)
		.sort();
	if (files.length === 0) throw new Error("No D1 migration SQL files found");
	const manifestPath =
		options.manifestPath ??
		path.join(directory, "..", "migration-integrity.json");
	if (existsSync(manifestPath)) {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
			migrations: { name: string }[];
		};
		assertMigrationOrder(
			files,
			manifest.migrations.map(({ name }) => name),
		);
	}

	const timestamps = new Set<string>();
	const pragmaOffenders: string[] = [];
	for (const name of files) {
		const match = /^(\d{14})_[^/]+\/migration\.sql$/.exec(name);
		if (!match) {
			throw new Error(
				`${name}: expected <14-digit timestamp>_<slug>/migration.sql`,
			);
		}
		const timestamp = match[1] as string;
		if (timestamps.has(timestamp)) {
			throw new Error(`${name}: duplicate migration timestamp ${timestamp}`);
		}
		timestamps.add(timestamp);
		let sql: string;
		try {
			sql = readFileSync(path.join(directory, name), "utf8");
		} catch {
			throw new Error(`${name}: missing migration.sql`);
		}
		const result = inspectMigration(name, sql);
		if (!isAppliedHistory(name, appliedBaseline)) {
			if (DISABLES_FOREIGN_KEYS.test(sql)) pragmaOffenders.push(name);
			if (result.destructive.length > 0 && !result.reviewed) {
				throw new Error(
					`${name}: destructive DDL (${result.destructive.join(", ")}) requires ` +
						"an explicit `-- tedix: destructive-reviewed Work-Item: <uuid>` directive and a reviewed data-preservation plan",
				);
			}
		}
		if (result.remoteIncompatible.length > 0) {
			throw new Error(
				`${name}: D1 remote migration parser incompatibility (${result.remoteIncompatible.join(", ")}); ` +
					"rewrite trigger CASE expressions without a nested END token",
			);
		}
	}

	// Cascade fixtures intentionally contain only SQL. The canonical migration
	// tree must have every snapshot, including if all of them were removed.
	if (
		path.resolve(directory) === MIGRATIONS_DIR ||
		files.some((name) =>
			existsSync(
				path.join(
					directory,
					name.replace(/\/migration\.sql$/, "/snapshot.json"),
				),
			),
		)
	) {
		assertSnapshotPerMigration(directory, files);
	}

	// Reported after the cascade check on purpose: when a migration has both, the
	// cascade path names the rows at risk, which is the more useful first error.
	checkCascadeSafety(directory, files, appliedBaseline);
	if (pragmaOffenders.length > 0) {
		throw new Error(
			`${pragmaOffenders.join(", ")}: remove \`PRAGMA foreign_keys=OFF\`. D1 ` +
				"applies each migration inside a transaction, where that pragma is a " +
				"no-op, so it protects nothing and misrepresents the migration as safe. " +
				"If this migration drops a table another table references ON DELETE " +
				"CASCADE, the cascade will fire; defuse it explicitly.",
		);
	}
	return files;
}

if (
	import.meta.main ||
	(process.argv[1] &&
		path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
) {
	if (process.argv.includes("--help")) {
		console.log(
			"Usage: check-migrations.ts — verify D1 migration safety and replay the cascade graph",
		);
	} else {
		const files = checkMigrations();
		console.log(
			`D1 migration safety check passed (${files.length} migration(s); cascade graph replayed)`,
		);
	}
}
