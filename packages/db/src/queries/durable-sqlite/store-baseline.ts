import { createHash } from "node:crypto";
import { openSessionIntentStore } from "../../session-intent-store/store";
import { openWalletStore } from "../../wallet-store/store";
import { sessionIntentStoreMigrations } from "../../session-intent-store/migrations";
import { walletStoreMigrations } from "../../wallet-store/migrations";

/** Only counts leave the object. No table name or SQL comes from the caller. */
export function checkStoreBaseline(
	storage: DurableObjectStorage,
	kind: "intent" | "wallet",
) {
	const intent = kind === "intent";
	const table = intent ? "session_intent" : "wallet_events";
	const required = intent
		? ["grant_kind", "granted_tenant_id", "reauth_started_at"]
		: ["kind", "expires_at", "hold_context", "idempotency_key"];
	const baseline = Object.keys(
		intent ? sessionIntentStoreMigrations : walletStoreMigrations,
	).sort()[0]!;
	const { sql } = storage;
	const columns = () =>
		sql
			.exec<{ name: string }>(`PRAGMA table_info(${table})`)
			.toArray()
			.map((c) => c.name);
	const current = (names: string[]) =>
		sql.exec("PRAGMA table_info(__drizzle_migrations)").toArray().length > 0 &&
		sql
			.exec("SELECT 1 FROM __drizzle_migrations WHERE name=? LIMIT 1", baseline)
			.toArray().length === 1 &&
		required.every((key) => names.includes(key));
	return storage.transactionSync(() => {
		const names = columns();
		if (!names.length) return "absent";
		if (current(names)) return "current";
		const projection = names
			.map((n) => '"' + n.replaceAll('"', '""') + '"')
			.join(",");
		const fingerprint = () => {
			const hash = createHash("sha256");
			for (const row of sql.exec(
				`SELECT ${projection} FROM ${table} ORDER BY rowid`,
			))
				hash.update(JSON.stringify(names.map((name) => row[name])) + "\n");
			return hash.digest("hex");
		};
		const before = fingerprint();
		if (intent) openSessionIntentStore(storage);
		else openWalletStore(storage);
		if (!current(columns()) || fingerprint() !== before)
			throw new Error("Store baseline preservation check failed");
		return "upgraded";
	});
}
