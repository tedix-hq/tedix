/**
 * Applies the core D1 migrations to the local state directory.
 *
 * `wrangler d1 migrations apply` starts a new Miniflare, and with it a workerd
 * process, for every migration. With hundreds of migrations that is minutes
 * of start-up on a first run, most of it on small Macs and virtual machines.
 * This applies the same SQL and records the same ledger rows, in groups that
 * each run in one `d1 execute` call (one atomic batch per group).
 */
import { spawn } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";

export const LOCAL_MIGRATION_GROUP_SIZE = 50;

export interface LocalMigrationPlan {
	table: string;
	names: string[];
	directory: string;
}

function quoteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

/** The migration folders Wrangler would apply, in the order it applies them. */
export function readLocalMigrationPlan(dbRoot: string): LocalMigrationPlan {
	const config = parse(
		readFileSync(join(dbRoot, "wrangler.jsonc"), "utf8"),
	) as {
		d1_databases?: { migrations_dir?: string; migrations_table?: string }[];
	};
	const database = config.d1_databases?.[0];
	const directory = join(dbRoot, database?.migrations_dir ?? "migrations");
	const names = readdirSync(directory)
		.filter((name) => existsSync(join(directory, name, "migration.sql")))
		.map((name) => `${name}/migration.sql`)
		.sort();
	return {
		table: database?.migrations_table ?? "d1_migrations",
		names,
		directory,
	};
}

export function migrationGroupSql(
	plan: LocalMigrationPlan,
	names: readonly string[],
): string {
	return names
		.map(
			(name) =>
				`${readFileSync(join(plan.directory, name), "utf8")}\nINSERT INTO ${quoteIdentifier(plan.table)} (name)\nvalues ('${name.replace(/'/g, "''")}');\n`,
		)
		.join("\n");
}

export function createLedgerSql(table: string): string {
	return `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table)}(
		id         INTEGER PRIMARY KEY AUTOINCREMENT,
		name       TEXT UNIQUE,
		applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);`;
}

function dev(
	dbRoot: string,
	args: string[],
	environment: Record<string, string>,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn(
			"bun",
			[
				"../../scripts/dev-local.ts",
				"--",
				"wrangler",
				"d1",
				"execute",
				"DB",
				...args,
			],
			{
				cwd: dbRoot,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, ...environment },
			},
		);
		let stdout = "";
		let tail = "";
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString();
			tail = `${tail}${chunk.toString()}`.slice(-8_000);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			tail = `${tail}${chunk.toString()}`.slice(-8_000);
		});
		child.once("error", reject);
		child.once("exit", (code, signal) =>
			code === 0
				? resolve(stdout)
				: reject(
						new Error(
							`Applying local migrations failed (${code ?? signal ?? "unknown"})\n${tail.trim()}`,
						),
					),
		);
	});
}

function appliedNames(output: string, table: string): Set<string> {
	const start = output.indexOf("[");
	const results = JSON.parse(output.slice(start)) as {
		results?: { name?: unknown }[];
	}[];
	const rows = results.at(-1)?.results ?? [];
	if (!Array.isArray(rows))
		throw new Error(`Could not read the ${table} ledger`);
	return new Set(
		rows.flatMap((row) => (typeof row.name === "string" ? [row.name] : [])),
	);
}

async function applyPending(options: {
	dbRoot: string;
	environment: Record<string, string>;
	progress?: (applied: number, total: number) => void;
	groupSize: number;
	through?: string;
}): Promise<void> {
	const { dbRoot, environment, progress, groupSize, through } = options;
	const plan = readLocalMigrationPlan(dbRoot);
	if (through) {
		if (!plan.names.includes(through))
			throw new Error(`Unknown D1 migration ${through}`);
		plan.names = plan.names.filter((name) => name <= through);
	}
	const ledger = appliedNames(
		await dev(
			dbRoot,
			[
				"--json",
				`--command=${createLedgerSql(plan.table)} SELECT name FROM ${quoteIdentifier(plan.table)} ORDER BY id;`,
			],
			environment,
		),
		plan.table,
	);
	const pending = plan.names.filter((name) => !ledger.has(name));
	let applied = plan.names.length - pending.length;
	progress?.(applied, plan.names.length);
	if (pending.length === 0) return;
	const scratch = mkdtempSync(join(tmpdir(), "tedix-local-migrations-"));
	try {
		for (let index = 0; index < pending.length; index += groupSize) {
			const group = pending.slice(index, index + groupSize);
			const file = join(scratch, "group.sql");
			writeFileSync(file, migrationGroupSql(plan, group));
			await dev(dbRoot, [`--file=${file}`], environment);
			applied += group.length;
			progress?.(applied, plan.names.length);
		}
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/**
 * Applies every migration not yet in the ledger. `progress` runs before the
 * first group and after each one with the number applied and the total. A
 * group either commits with its ledger rows or not at all, so after the local
 * database process drops out from under a call (a busy Mac) the ledger is
 * read again and only what is missing is applied.
 */
export async function applyLocalMigrations(options: {
	dbRoot: string;
	environment?: Record<string, string>;
	progress?: (applied: number, total: number) => void;
	groupSize?: number;
	/** Stop after this migration. */
	through?: string;
}): Promise<void> {
	const settings = {
		dbRoot: options.dbRoot,
		environment: options.environment ?? {},
		progress: options.progress,
		groupSize: options.groupSize ?? LOCAL_MIGRATION_GROUP_SIZE,
		through: options.through,
	};
	for (let attempt = 1; ; attempt++) {
		try {
			return await applyPending(settings);
		} catch (error) {
			if (attempt === 3 || !/ECONN|socket hang up|workerd/i.test(String(error)))
				throw error;
		}
	}
}

if (import.meta.main) {
	const dbRoot = join(import.meta.dir, "../../packages/db");
	await applyLocalMigrations({
		dbRoot,
		progress: (applied, total) =>
			console.log(`→ Applying database migrations (${applied} of ${total})`),
	});
}
