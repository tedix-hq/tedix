/**
 * The stale-delegation sweep cancels kernel-delegation Work Items whose latest
 * Attempt failed and that nobody retried for a week. These tests pin the
 * candidate predicate (source, age, latest-attempt state, no active attempt),
 * the recorded reason, the bound, and idempotence.
 */

import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import type { DbQueryClient } from "../../query-client";
import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../../test/test-postgres";
import {
	STALE_FAILED_DELEGATION_REASON,
	sweepStaleFailedDelegationWorkItems,
	sweepUncontractedChildWorkItems,
} from "./stale-delegation-sweep";

const NOW = "2026-10-09T12:00:00.000Z";
const EIGHT_DAYS_AGO = "2026-10-01T12:00:00.000Z";
const TWO_DAYS_AGO = "2026-10-07T12:00:00.000Z";
const DELEGATION = { source: "kernelRuntime.directDelegation" };

let engine: PostgresTestEngine;
let db: DbQueryClient;

async function seedItem(params: {
	id: string;
	org?: string;
	disposition?: string;
	provenance?: { source: string };
	updatedAt?: string;
}) {
	await engine.query(
		`INSERT INTO work_items (id,org_id,title,disposition,provenance,created_at,updated_at,admission_spec_revision)
			 VALUES ($1,$2,$3,$4,$5,$6,$7,'test')`,
		[
			params.id,
			params.org ?? "org-1",
			`Item ${params.id}`,
			params.disposition ?? "accepted",
			params.provenance ?? DELEGATION,
			EIGHT_DAYS_AGO,
			params.updatedAt ?? EIGHT_DAYS_AGO,
		],
	);
}

async function seedAttempt(params: {
	workItemId: string;
	org?: string;
	number?: number;
	state?: "failed" | "finished" | "running" | "queued";
	finishedAt?: string | null;
}) {
	const state = params.state ?? "failed";
	const terminal = state === "failed" || state === "finished";
	const org = params.org ?? "org-1";
	const number = params.number ?? 1;
	const id = `${params.workItemId}-attempt-${number}`;
	const admissionId = `admission-${id}`;
	const executorId = `tedi-${org}`;
	const expiresAt = terminal ? TWO_DAYS_AGO : "2026-10-10T12:00:00.000Z";
	await engine.query(
		`INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
		VALUES ($1,$2,$3,1,'test','tedi',$4,'admitted',$5,$6,$5)`,
		[
			admissionId,
			org,
			params.workItemId,
			executorId,
			EIGHT_DAYS_AGO,
			expiresAt,
		],
	);
	await engine.query(
		`INSERT INTO work_attempts
			(id,admission_id,work_item_id,org_id,executor_type,executor_id,runtime_state,outcome,attempt_number,started_at,heartbeat_at,finished_at,expires_at)
		VALUES ($1,$2,$3,$4,'tedi',$5,$6,$7,$8,$9,$9,$10,$11)`,
		[
			id,
			admissionId,
			params.workItemId,
			org,
			executorId,
			state,
			terminal ? (state === "failed" ? "failed" : "succeeded") : null,
			number,
			EIGHT_DAYS_AGO,
			terminal ? (params.finishedAt ?? EIGHT_DAYS_AGO) : null,
			expiresAt,
		],
	);
}

async function disposition(id: string) {
	const {
		rows: [row],
	} = await engine.query<{ disposition: string }>(
		"SELECT disposition FROM work_items WHERE id=$1",
		[id],
	);
	return row?.disposition;
}

beforeEach(async () => {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	({ db, engine } = fixture);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-1','First','first'), ('org-2','Second','second');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('tedi-org-1','org-1','First','first'), ('tedi-org-2','org-2','Second','second');
	`);
});

describe("sweepStaleFailedDelegationWorkItems", () => {
	it("cancels an abandoned failed delegation with the recorded reason", async () => {
		await seedItem({ id: "stale" });
		await seedAttempt({ workItemId: "stale" });

		const result = await sweepStaleFailedDelegationWorkItems(db, {
			now: NOW,
			scope: {
				orgId: "org-1",
				ids: ["stale", ...Array.from({ length: 150 }, (_, i) => `absent-${i}`)],
			},
		});

		expect(result).toEqual({ observed: 1, cancelled: 1, skipped: 0 });
		expect(await disposition("stale")).toBe("cancelled");
		const {
			rows: [event],
		} = await engine.query(
			"SELECT event_type, actor_type, payload FROM work_events WHERE work_item_id='stale'",
		);
		expect(event?.event_type).toBe("work.cancelled");
		expect(event?.actor_type).toBe("system");
		expect(event?.payload).toMatchObject({
			reason: STALE_FAILED_DELEGATION_REASON,
			workItemVersion: 2,
		});
	});

	it("is idempotent", async () => {
		await seedItem({ id: "stale" });
		await seedAttempt({ workItemId: "stale" });
		await sweepStaleFailedDelegationWorkItems(db, { now: NOW });

		const again = await sweepStaleFailedDelegationWorkItems(db, { now: NOW });

		expect(again).toEqual({ observed: 0, cancelled: 0, skipped: 0 });
		expect(
			(await engine.query("SELECT COUNT(*)::int AS n FROM work_events"))
				.rows[0],
		).toEqual({ n: 1 });
	});

	it("leaves items that are not stale failed kernel delegations alone", async () => {
		// Latest attempt failed only two days ago.
		await seedItem({ id: "recent-failure" });
		await seedAttempt({
			workItemId: "recent-failure",
			finishedAt: TWO_DAYS_AGO,
		});
		// Old failure, but the item itself was touched recently.
		await seedItem({ id: "recently-touched", updatedAt: TWO_DAYS_AGO });
		await seedAttempt({ workItemId: "recently-touched" });
		// Old failure superseded by a newer running attempt (a retry).
		await seedItem({ id: "retried-running" });
		await seedAttempt({ workItemId: "retried-running", number: 1 });
		await seedAttempt({
			workItemId: "retried-running",
			number: 2,
			state: "running",
		});
		// Old failure superseded by a queued attempt.
		await seedItem({ id: "retried-queued" });
		await seedAttempt({ workItemId: "retried-queued", number: 1 });
		await seedAttempt({
			workItemId: "retried-queued",
			number: 2,
			state: "queued",
		});
		// Latest attempt succeeded; an earlier one failed.
		await seedItem({ id: "later-success" });
		await seedAttempt({ workItemId: "later-success", number: 1 });
		await seedAttempt({
			workItemId: "later-success",
			number: 2,
			state: "finished",
		});
		// Same shape but not a kernel delegation.
		await seedItem({ id: "manual", provenance: { source: "cli" } });
		await seedAttempt({ workItemId: "manual" });
		// Never attempted.
		await seedItem({ id: "no-attempts" });
		// Already terminal.
		await seedItem({ id: "done" });
		await seedAttempt({ workItemId: "done" });
		await engine.exec(
			"UPDATE work_items SET disposition='completed' WHERE id='done'",
		);

		const result = await sweepStaleFailedDelegationWorkItems(db, { now: NOW });

		expect(result).toEqual({ observed: 0, cancelled: 0, skipped: 0 });
		for (const id of [
			"recent-failure",
			"recently-touched",
			"retried-running",
			"retried-queued",
			"later-success",
			"manual",
			"no-attempts",
		]) {
			expect(await disposition(id)).toBe("accepted");
		}
		expect(await disposition("done")).toBe("completed");
	});

	it("cancels each item within its own org and bounds a pass by limit", async () => {
		await seedItem({ id: "a", org: "org-1" });
		await seedAttempt({ workItemId: "a", org: "org-1" });
		await seedItem({ id: "b", org: "org-2" });
		await seedAttempt({ workItemId: "b", org: "org-2" });
		await seedItem({ id: "c", org: "org-2" });
		await seedAttempt({ workItemId: "c", org: "org-2" });

		const first = await sweepStaleFailedDelegationWorkItems(db, {
			now: NOW,
			limit: 2,
		});
		expect(first).toEqual({ observed: 2, cancelled: 2, skipped: 0 });
		const second = await sweepStaleFailedDelegationWorkItems(db, {
			now: NOW,
			limit: 2,
		});
		expect(second).toEqual({ observed: 1, cancelled: 1, skipped: 0 });

		const { rows: events } = await engine.query(
			"SELECT org_id, work_item_id FROM work_events ORDER BY org_id, work_item_id",
		);
		expect(events).toEqual([
			{ org_id: "org-1", work_item_id: "a" },
			{ org_id: "org-2", work_item_id: "b" },
			{ org_id: "org-2", work_item_id: "c" },
		]);
	});
});

it("cancels legacy children with a reason, preserving allocated children, ordinary Work and active runs", async () => {
	for (const id of ["legacy", "allocated", "active", "ordinary"])
		await seedItem({ id });
	await engine.exec(
		`UPDATE work_items SET metadata='{"childDelegation":{"parentAttemptId":"parent","rootId":"root"}}' WHERE id <> 'ordinary';`,
	);
	await engine.query(
		"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at) VALUES('allocated','org-1','allocated','work.accepted','system','test',$1,$2)",
		[{ taskContract: { version: 2 } }, NOW],
	);
	await seedAttempt({
		workItemId: "active",
		state: "running",
		finishedAt: null,
	});
	expect(
		await sweepUncontractedChildWorkItems(db, {
			now: NOW,
			scope: {
				orgId: "org-1",
				ids: [
					"legacy",
					"allocated",
					"active",
					"ordinary",
					...Array.from({ length: 150 }, (_, i) => `absent-${i}`),
				],
			},
		}),
	).toEqual({
		observed: 1,
		cancelled: 1,
		skipped: 0,
	});
	expect(await disposition("legacy")).toBe("cancelled");
	for (const id of ["allocated", "active", "ordinary"])
		expect(await disposition(id)).toBe("accepted");
	const {
		rows: [event],
	} = await engine.query<{ payload: { reason: string } }>(
		"SELECT payload FROM work_events WHERE work_item_id='legacy'",
	);
	expect(event?.payload.reason).toMatch(/^task_contract_missing:/);
	expect(
		(await sweepUncontractedChildWorkItems(db, { now: NOW })).cancelled,
	).toBe(0);
});
