/**
 * Attaches or detaches the rollback change-capture triggers one table per
 * transaction, in deterministic schema/table order, with a bounded
 * lock_timeout and retry pass for busy tables.
 *
 * Running all ~345 DROP/CREATE TRIGGER statements inside a single DO block
 * holds AccessExclusiveLock (DROP TRIGGER) across every visited table until
 * the whole block commits, which deadlocks against concurrent multi-table
 * queries and stalls live traffic. One-table transactions never hold locks on
 * two relations at once, eliminating multi-table lock-order deadlocks.
 */
import type { PgQuery } from "../../../scripts/db/core-copy.ts";

export type CaptureAction = "attach" | "detach";

export interface CaptureOptions {
	/** Per-table lock_timeout in milliseconds (default 500). */
	lockTimeoutMs?: number;
	/** Maximum passes over busy tables before failing (default 3). */
	maxAttempts?: number;
	/** Delay between retry passes in milliseconds (default 150). */
	retryDelayMs?: number;
	/** Test hook: replaces setTimeout. */
	wait?: (ms: number) => Promise<unknown>;
}

export interface CaptureResult {
	action: CaptureAction;
	updated: number;
	retries: number;
}

interface TargetTable {
	schema_name: string;
	table_name: string;
}

const IDENT = /^[a-z_][a-z0-9_]*$/;
const DEFAULT_LOCK_TIMEOUT_MS = 500;
const DEFAULT_MAX_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 150;

const defaultWait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isRetryableLockError(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	if (code === "55P03" || code === "40P01") return true;
	const message = error instanceof Error ? error.message : String(error ?? "");
	return /lock timeout|deadlock detected/i.test(message);
}

function targetListQuery(action: CaptureAction): string {
	if (action === "attach") {
		return `SELECT n.nspname AS schema_name, c.relname AS table_name
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE n.nspname IN ('public', 'catalog')
			AND c.relkind IN ('r', 'p')
			AND NOT c.relispartition
			AND c.relname NOT IN ('cutover_changes', 'core_copy_migrations', 'core_copy_schema_locks')
		ORDER BY n.nspname, c.relname`;
	}
	return `SELECT n.nspname AS schema_name, c.relname AS table_name
	FROM pg_trigger t
	JOIN pg_class c ON c.oid = t.tgrelid
	JOIN pg_namespace n ON n.oid = c.relnamespace
	WHERE t.tgname = 'cutover_capture'
		AND NOT t.tgisinternal
		AND NOT c.relispartition
	ORDER BY n.nspname, c.relname`;
}

function statementFor(
	action: CaptureAction,
	schema: string,
	table: string,
	lockTimeoutMs: number,
): string {
	const qualified = `"${schema}"."${table}"`;
	const ddl =
		action === "attach"
			? `CREATE OR REPLACE TRIGGER cutover_capture AFTER INSERT OR UPDATE OR DELETE ON ${qualified} FOR EACH ROW EXECUTE FUNCTION cutover_capture()`
			: `DROP TRIGGER IF EXISTS cutover_capture ON ${qualified}`;
	return `BEGIN; SET LOCAL lock_timeout = '${lockTimeoutMs}ms'; ${ddl}; COMMIT;`;
}

export async function manageCaptureTriggers(
	query: PgQuery,
	action: CaptureAction,
	options: CaptureOptions = {},
): Promise<CaptureResult> {
	const lockTimeoutMs = Math.max(
		1,
		Math.trunc(options.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS),
	);
	const maxAttempts = Math.max(
		1,
		Math.trunc(options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS),
	);
	const retryDelayMs = Math.max(
		0,
		Math.trunc(options.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS),
	);
	const sleep = options.wait ?? defaultWait;

	const listed = await query(targetListQuery(action), []);
	let pending = (listed.rows as unknown as TargetTable[]).filter(
		(row) => IDENT.test(row.schema_name) && IDENT.test(row.table_name),
	);

	let updated = 0;
	let retries = 0;

	for (
		let attempt = 1;
		attempt <= maxAttempts && pending.length > 0;
		attempt += 1
	) {
		const failed: TargetTable[] = [];
		let lastError: unknown;
		for (const target of pending) {
			try {
				await query(
					statementFor(
						action,
						target.schema_name,
						target.table_name,
						lockTimeoutMs,
					),
					[],
				);
				updated += 1;
			} catch (error) {
				await query("ROLLBACK", []).catch(() => undefined);
				if (!isRetryableLockError(error)) throw error;
				retries += 1;
				lastError = error;
				failed.push(target);
			}
		}
		pending = failed;
		if (pending.length > 0) {
			if (attempt >= maxAttempts) {
				const names = pending
					.map((t) => `${t.schema_name}.${t.table_name}`)
					.join(", ");
				const cause =
					lastError instanceof Error ? lastError.message : String(lastError);
				throw new Error(
					`capture ${action} could not lock ${pending.length} table(s) after ${maxAttempts} attempts (${names}): ${cause}`,
				);
			}
			if (retryDelayMs > 0) await sleep(retryDelayMs);
		}
	}

	return { action, updated, retries };
}
