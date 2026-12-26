// Creates and upgrades the tables of the log databases. Tedix's install step
// (scripts/selfhost/install-schema.ts) runs this with `workerd test`, on the
// D1 service and storage the core Workers use, and reads the JSON lines it
// prints. `MODE` is `install` or `check`; check changes nothing.
const LEDGER = "tedix_logs_migrations";

/** Recorded migrations and their SHA-256, or null before the first install. */
async function recorded(db) {
	const table = await db
		.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.bind(LEDGER)
		.first();
	if (!table) return null;
	const { results } = await db
		.prepare(`SELECT name, sha256 FROM ${LEDGER}`)
		.all();
	return new Map(results.map((row) => [row.name, row.sha256]));
}

async function run(db, migrations, install) {
	const done = (await recorded(db)) ?? new Map();
	const changed = migrations.find(
		({ name, sha256 }) => done.has(name) && done.get(name) !== sha256,
	);
	if (changed)
		throw new Error(`${changed.name} has changed since it was applied`);
	const pending = migrations.filter(({ name }) => !done.has(name));
	const state = { recorded: done.size, applied: 0, pending: pending.length };
	if (!install || !pending.length)
		return { ...state, ...(pending[0] ? { next: pending[0].name } : {}) };

	if (!done.size) {
		const tables = await db
			.prepare("SELECT name FROM sqlite_master WHERE name = 'audit_events'")
			.first();
		if (tables)
			throw new Error(
				"it has tables but no record of the migrations that made them, so it was set up by hand",
			);
		// The columns Wrangler gives a migrations table, and the file's digest.
		await db
			.prepare(
				`CREATE TABLE IF NOT EXISTS ${LEDGER} (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL, sha256 TEXT NOT NULL)`,
			)
			.run();
	}
	for (const { name, sql, sha256 } of pending) {
		try {
			// One batch is one transaction: the tables and their record together.
			await db.batch([
				db.prepare(sql),
				db
					.prepare(`INSERT INTO ${LEDGER} (name, sha256) VALUES (?, ?)`)
					.bind(name, sha256),
			]);
		} catch (error) {
			throw new Error(`${name} failed: ${error.message}`);
		}
	}
	return {
		recorded: done.size + pending.length,
		applied: pending.length,
		pending: 0,
	};
}

export default {
	async test(_controller, env) {
		for (const binding of env.DATABASES) {
			let result;
			try {
				result = await run(
					env[binding],
					env.MIGRATIONS,
					env.MODE === "install",
				);
			} catch (error) {
				result = { error: error.message };
			}
			console.log(
				JSON.stringify({ event: "log_database", database: binding, ...result }),
			);
		}
	},
};
