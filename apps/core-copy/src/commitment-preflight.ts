import type { PgQuery } from "../../../scripts/db/core-copy-types.ts";

export const migration = "20261221051457_commitment-wake-outbox-triggers";
export const digest =
	"b06950f68a3f089a08315c7cced73655c7ab356f95d4c89b43f5cef4b5c4a401";

const relations = `WITH targets(name, suffix) AS (VALUES
	('work_items','work_item'), ('work_events','work_event'),
	('memory_facts','memory'), ('tedi_approval_requests','tedi_approval'),
	('commitment_wake_outbox',NULL))
SELECT name, c.reltuples AS estimated_rows,
	pg_total_relation_size(c.oid) AS bytes,
	CASE WHEN current_setting('track_counts') = 'on' THEN s.n_tup_ins END AS inserts,
	CASE WHEN current_setting('track_counts') = 'on' THEN s.n_tup_upd END AS updates,
	CASE WHEN current_setting('track_counts') = 'on' THEN s.n_tup_del END AS deletes,
	has_table_privilege(c.oid,'INSERT') AS can_insert,
	has_table_privilege(c.oid,'UPDATE') AS can_update,
	has_table_privilege(c.oid,'TRIGGER') AS can_create_trigger,
	c.relrowsecurity AS rls,
	CASE WHEN suffix IS NOT NULL AND c.oid IS NOT NULL THEN EXISTS (
		SELECT FROM pg_trigger WHERE tgrelid=c.oid AND tgname='commitment_wake_outbox_'||suffix
	) END AS trigger_present,
	locks.conflicting_holders, locks.waiters
FROM targets LEFT JOIN pg_class c ON c.relnamespace='public'::regnamespace AND c.relname=name
LEFT JOIN pg_stat_all_tables s ON s.relid=c.oid
LEFT JOIN LATERAL (
	SELECT count(*) FILTER (WHERE granted AND mode NOT IN ('AccessShareLock','RowShareLock')) AS conflicting_holders,
		count(*) FILTER (WHERE NOT granted) AS waiters
	FROM pg_locks WHERE locktype='relation' AND relation=c.oid
	AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
) locks ON c.oid IS NOT NULL`;

const functions = `WITH expected(signature) AS (VALUES
	('shift_at(text,interval)'), ('enqueue(text,text,text,text)'),
	('work_item_fn()'), ('work_event_fn()'), ('memory_fn()'), ('tedi_approval_fn()'))
SELECT signature, f IS NOT NULL AS present, has_function_privilege(f,'EXECUTE') AS can_execute
FROM expected CROSS JOIN LATERAL (
	SELECT to_regprocedure('public.commitment_wake_outbox_'||signature) AS f
) resolved`;

const state = `SELECT statement_timestamp() AS sampled_at, pg_is_in_recovery() AS replica,
	stats_reset, has_schema_privilege('public','CREATE') AS can_create,
	has_schema_privilege('public','USAGE') AS can_use,
	pg_has_role('pg_read_all_stats','USAGE') AS full_stats_visibility,
	(SELECT max(extract(epoch FROM now()-xact_start)) FROM pg_stat_activity
	 WHERE datname=current_database() AND pid<>pg_backend_pid()) AS oldest_visible_transaction_seconds,
	EXISTS (SELECT FROM pg_index i JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attname='id'
	 WHERE i.indrelid=to_regclass('public.commitment_wake_outbox') AND i.indisunique
	 AND i.indisvalid AND i.indimmediate AND i.indpred IS NULL AND i.indnkeyatts=1
	 AND i.indkey[0]=a.attnum) AS unique_outbox_id
FROM pg_stat_database WHERE datname=current_database()`;

const ledger = `SELECT EXISTS (SELECT FROM public.core_copy_migrations WHERE name='${migration}') AS recorded,
	(SELECT sha256='${digest}' FROM public.core_copy_migrations WHERE name='${migration}') AS digest_matches,
	EXISTS (SELECT FROM public.core_copy_migration_steps WHERE name='${migration}' AND applied_at IS NULL) AS unfinished_steps`;

// A prefix by primary key is biased. Only a complete sample measures the whole queue.
const queue = `WITH sample AS MATERIALIZED (
	SELECT next_send_at, due_at, completed_at FROM public.commitment_wake_outbox ORDER BY id LIMIT 257
), pending AS (
	SELECT next_send_at::timestamptz AS send_at, due_at::timestamptz AS due
	FROM sample WHERE completed_at IS NULL
)
SELECT (SELECT count(*) FROM sample) AS sampled, (SELECT count(*)=257 FROM sample) AS possibly_truncated,
	count(*) AS pending_in_sample, count(*) FILTER (WHERE send_at<=now()) AS ready_in_sample,
	count(*) FILTER (WHERE due<=now()) AS due_in_sample,
	max(extract(epoch FROM now()-due)) FILTER (WHERE due<=now()) AS oldest_due_seconds_in_sample,
	count(*) FILTER (WHERE send_at>due+interval '30 seconds') AS delayed_in_sample,
	(SELECT count(*) FROM sample WHERE completed_at::timestamptz BETWEEN now()-interval '5 minutes' AND now()) AS completed_last_5m_in_sample
FROM pending`;

export async function commitmentPreflight(query: PgQuery) {
	const read = async (sql: string) => (await query(sql, [])).rows;
	// A denied table or timeout should not hide independent catalog results.
	async function probe(sql: string) {
		await read("SAVEPOINT probe");
		try {
			return await read(sql);
		} catch {
			await read("ROLLBACK TO SAVEPOINT probe");
			return null;
		} finally {
			await read("RELEASE SAVEPOINT probe");
		}
	}
	await read("BEGIN READ ONLY");
	try {
		await read("SET LOCAL statement_timeout = '1500ms'");
		await read("SET LOCAL lock_timeout = '150ms'");
		await read("SET LOCAL search_path = pg_catalog");
		// Avoid JIT startup when discouraging sequential plans on small tables.
		await read("SET LOCAL jit = off");
		await read("SET LOCAL enable_seqscan = off");
		const plan = await probe(`EXPLAIN (FORMAT JSON) ${queue}`);
		const root = (
			plan?.[0]?.["QUERY PLAN"] as
				| { Plan: { Plans?: Record<string, unknown>[] } }[]
				| undefined
		)?.[0]?.Plan;
		const limit = root?.Plans?.find(
			(node) => node["Subplan Name"] === "CTE sample",
		);
		const scan = (limit?.Plans as Record<string, unknown>[] | undefined)?.[0];
		const indexed =
			limit?.["Node Type"] === "Limit" &&
			scan?.["Node Type"] === "Index Scan" &&
			scan["Relation Name"] === "commitment_wake_outbox" &&
			!scan.Filter;
		return {
			migration,
			digest,
			unknown:
				"Null means unavailable or not applicable. Privileges are for the reporting connection only.",
			state: (await probe(state))?.[0] ?? null,
			tables: await probe(relations),
			functions: await probe(functions),
			ledger: (await probe(ledger))?.[0] ?? null,
			checkpoint:
				(
					await probe(`SELECT extract(epoch FROM through::timestamptz) AS through_epoch
				FROM public.platform_cron_checkpoints WHERE schedule_id='commitment-wakes' LIMIT 1`)
				)?.[0] ?? null,
			queuePrefix: indexed ? ((await probe(queue))?.[0] ?? null) : null,
			unmeasured: [
				"runtime role privileges",
				"writer p95 and errors",
				"retry attempts (delay is not proof of retry)",
				"queue delivery rate",
				"global backlog and oldest due when prefix is truncated or unavailable",
				"checkpoint advancement and counter deltas require two samples",
			],
		};
	} finally {
		await read("ROLLBACK");
	}
}
