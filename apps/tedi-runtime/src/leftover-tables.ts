// Leftovers of removed trials.
const LEFTOVER_TABLES = [
	"agent_session_states",
	"agent_objectives",
	"agent_session_objective_ops",
	"agent_entitlement_floor",
	"wave_4b1_fixture",
	"wave_4b1_session_states",
	"wave_4b1_objectives",
	"wave_4b1_session_objective_ops",
	"wave_4b1_entitlement_floor",
	"agent_telegram_secret",
	"agent_telegram_secret_restore_probe",
];

/** One read on a store that has none of them, which is nearly every start. */
export function dropLeftoverTables(sql: SqlStorage): void {
	const found = sql
		.exec<{ name: string }>(
			`SELECT name FROM sqlite_master WHERE type='table' AND name IN (${LEFTOVER_TABLES.map(() => "?").join(",")})`,
			...LEFTOVER_TABLES,
		)
		.toArray();
	for (const { name } of found) sql.exec(`DROP TABLE IF EXISTS ${name}`);
}
