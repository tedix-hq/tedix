import type {
	DispatchShadowSample,
	DispatchShadowSampleInput,
} from "@tedix/db/queries/durable-sqlite/organization-dispatch-shadow-rpc";
import type {
	readDispatchShadowReference,
	readDispatchShadowSource,
} from "@tedix/db/queries/work-items/dispatch-shadow";
import { leaseHoldsSlot, readLease } from "./organization-attempt-lease";

type Source = Awaited<ReturnType<typeof readDispatchShadowSource>>;
type Reference = Awaited<ReturnType<typeof readDispatchShadowReference>>;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS dispatch_shadow_snapshot (
	id INTEGER PRIMARY KEY CHECK (id = 1),
	observed_at TEXT NOT NULL,
	generation TEXT NOT NULL,
	receipt TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_shadow_work (
	id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at TEXT NOT NULL,
	start_at TEXT, executor_id TEXT, active_attempt INTEGER NOT NULL,
	lane_ready INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_shadow_due (
	kind TEXT NOT NULL, object_id TEXT NOT NULL, due_at TEXT NOT NULL,
	lease_until TEXT NOT NULL, PRIMARY KEY (kind, object_id)
);
CREATE INDEX IF NOT EXISTS dispatch_shadow_due_time
	ON dispatch_shadow_due (due_at, kind, object_id);
CREATE TABLE IF NOT EXISTS dispatch_shadow_pool (
	id TEXT PRIMARY KEY, capacity INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dispatch_shadow_reservation (
	id TEXT PRIMARY KEY, pool_id TEXT NOT NULL, quantity INTEGER NOT NULL,
	expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS dispatch_shadow_reservation_pool
	ON dispatch_shadow_reservation (pool_id, expires_at);
`;

function readReady(sql: SqlStorage, now: string) {
	return sql
		.exec<{ id: string; version: number }>(
			`SELECT id, version FROM dispatch_shadow_work WHERE lane_ready = 1
		AND (start_at IS NULL OR start_at <= ?) ORDER BY id`,
			now,
		)
		.toArray();
}

export function recordDispatchShadowSample(
	storage: DurableObjectStorage,
	input: DispatchShadowSampleInput,
	source: Source,
	reference: Reference,
): DispatchShadowSample {
	const { sql } = storage;
	sql.exec(SCHEMA);
	return storage.transactionSync(() => {
		const previous = sql
			.exec<{ observed_at: string; generation: string; receipt: string }>(
				"SELECT observed_at, generation, receipt FROM dispatch_shadow_snapshot WHERE id = 1",
			)
			.toArray()[0];
		if (previous && previous.observed_at > input.now)
			throw new Error(
				"Dispatch shadow sample is older than the organization snapshot",
			);
		if (previous?.observed_at === input.now)
			return JSON.parse(previous.receipt) as DispatchShadowSample;

		const previousReady =
			input.previous && input.previous.generation === previous?.generation
				? readReady(sql, input.previous.observedAt)
				: [];
		// A restore may put local state behind the durable global summary.
		const restored =
			input.previous !== null &&
			(!previous ||
				previous.observed_at < input.previous.observedAt ||
				(previous.observed_at === input.previous.observedAt &&
					previous.generation !== input.previous.generation));

		sql.exec(`
			DELETE FROM dispatch_shadow_reservation;
			DELETE FROM dispatch_shadow_pool;
			DELETE FROM dispatch_shadow_due;
			DELETE FROM dispatch_shadow_work;
		`);
		const generation = crypto.randomUUID();
		const receipt: DispatchShadowSample = {
			summary: null,
			mismatches: 0,
			truncated: !source || !reference,
			restored: restored && Boolean(source && reference),
			staleSummaryRefused: false,
			previousCandidatesRefused: 0,
		};
		if (source && reference) {
			sql.exec(
				`INSERT INTO dispatch_shadow_work
				SELECT value->>'id', value->>'version', value->>'createdAt', value->>'startAt',
					value->>'executorId', value->>'activeAttempt', value->>'laneReady'
				FROM json_each(?)`,
				JSON.stringify(source.items),
			);
			sql.exec(
				`INSERT INTO dispatch_shadow_due
				SELECT value->>'kind', value->>'objectId', value->>'dueAt', value->>'leaseUntil'
				FROM json_each(?)`,
				JSON.stringify(source.due),
			);
			sql.exec(
				`INSERT INTO dispatch_shadow_pool
				SELECT value->>'id', value->>'capacity' FROM json_each(?)`,
				JSON.stringify(source.resources),
			);
			sql.exec(
				`INSERT INTO dispatch_shadow_reservation
				SELECT value->>'id', value->>'poolId', value->>'quantity', value->>'expiresAt'
				FROM json_each(?)`,
				JSON.stringify(source.holders),
			);
			const ready = readReady(sql, input.now);
			const currentReady = new Map(ready.map((row) => [row.id, row.version]));
			receipt.previousCandidatesRefused = previousReady.filter(
				({ id, version }) => {
					const lease = readLease(sql, id);
					return (
						currentReady.get(id) !== version ||
						(lease && leaseHoldsSlot(lease, input.now))
					);
				},
			).length;
			const dispatchable = sql
				.exec<{ id: string }>(
					`SELECT id FROM dispatch_shadow_work WHERE executor_id IS NOT NULL
					AND active_attempt = 0 AND (start_at IS NULL OR start_at <= ?)
					ORDER BY created_at, id`,
					input.now,
				)
				.toArray()
				.map((row) => row.id);
			const due = sql
				.exec<{ kind: string; object_id: string }>(
					`SELECT kind, object_id FROM dispatch_shadow_due
					WHERE due_at <= ? AND lease_until <= ? ORDER BY due_at, kind, object_id`,
					input.now,
					input.now,
				)
				.toArray()
				.map((row) => [row.kind, row.object_id]);
			const resources = sql
				.exec<{ id: string; capacity: number; reserved: number }>(
					`SELECT p.id, p.capacity, COALESCE(SUM(r.quantity), 0) AS reserved
					FROM dispatch_shadow_pool p LEFT JOIN dispatch_shadow_reservation r
					ON r.pool_id = p.id AND r.expires_at > ?
					GROUP BY p.id ORDER BY p.id`,
					input.now,
				)
				.toArray();
			receipt.mismatches = [
				[ready.map((row) => row.id), reference.ready],
				[dispatchable, reference.dispatchable],
				[due, reference.due],
				[
					resources.map((r) => [r.id, r.capacity, r.reserved]),
					reference.resources,
				],
			].filter(
				([local, core]) => JSON.stringify(local) !== JSON.stringify(core),
			).length;
			if (receipt.mismatches === 0)
				receipt.summary = {
					observedAt: input.now,
					generation,
					ready: ready.length,
					dispatchable: dispatchable.length,
					due: due.length,
					saturated: resources.filter((r) => r.reserved >= r.capacity).length,
				};
		}
		sql.exec(
			`INSERT INTO dispatch_shadow_snapshot VALUES (1, ?, ?, '{}')
			ON CONFLICT (id) DO UPDATE SET observed_at = excluded.observed_at,
				generation = excluded.generation, receipt = excluded.receipt`,
			input.now,
			generation,
		);
		if (input.previous)
			receipt.staleSummaryRefused = !sql
				.exec(
					`SELECT 1 FROM dispatch_shadow_snapshot
					WHERE generation = ? AND observed_at = ?`,
					input.previous.generation,
					input.previous.observedAt,
				)
				.toArray().length;
		sql.exec(
			"UPDATE dispatch_shadow_snapshot SET receipt = ? WHERE id = 1",
			JSON.stringify(receipt),
		);
		return receipt;
	});
}
