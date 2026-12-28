import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DB_ROOT = new URL("../", import.meta.url);

/**
 * The D1 migration history in `drizzle/` is closed: nothing applies it, and
 * test fixtures replay it. Its files must stay exactly the recorded ones.
 */
export function assertClosedD1History(): number {
	const recorded = (
		JSON.parse(
			readFileSync(new URL("migration-integrity.json", DB_ROOT), "utf8"),
		) as { migrations: { name: string; sha256: string }[] }
	).migrations.map(({ name, sha256 }) => `${sha256} ${name}`);
	const directory = new URL("drizzle/", DB_ROOT);
	const found = readdirSync(fileURLToPath(directory), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => `${entry.name}/migration.sql`)
		.sort()
		.map(
			(name) =>
				`${createHash("sha256")
					.update(readFileSync(new URL(name, directory)))
					.digest("hex")} ${name}`,
		);
	const changed = [
		...recorded.filter((line) => !found.includes(line)),
		...found.filter((line) => !recorded.includes(line)),
	].map((line) => line.slice(65));
	if (changed.length)
		throw new Error(
			`The D1 migration history is closed; restore ${[...new Set(changed)].join(", ")}. Core schema changes go in src/schema-pg.`,
		);
	return found.length;
}
