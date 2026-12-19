import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { tediRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { buildRuntimeRunId } from "@tedix/api-contract/utils/runtime-identity";
import { listCommitmentChanges } from "@tedix/db/queries/work-items/commitment-change-list";
import {
	advanceCommitmentWakeCheckpoint,
	getCommitmentWakeCursor,
	listCommitmentWakeRetryPages,
	lastCommitmentWakeCheckpoint,
} from "@tedix/db/queries/work-items/commitment-wakes";
import {
	MIN_COMMITMENT_WAKE_INTERVAL_MS,
	processCommitmentWakePage,
} from "./commitment-wakes";
import { ensureCommitmentFollowup } from "../services/tedi-context-wake";
import { closeSettledCommitmentReminders } from "@tedix/db/queries/work-items/commitment-reminders";

// Most cases cover run state, not the spacing between a tedi's wakes.
const dispatchCommitmentWakes = (
	env: CloudflareEnv,
	scheduledTime: number,
	options: Parameters<typeof processCommitmentWakePage>[2] = {},
) =>
	processCommitmentWakePage(env, scheduledTime, {
		minWakeIntervalMs: 0,
		...options,
	});

const after = "2026-10-16T12:00:00.000Z";
const through = "2026-10-16T12:02:00.000Z";
const changedAt = "2026-10-16T12:01:00.000Z";

// Build the shared migrated-schema template at collection, not inside a timed
// test on a shared machine.
createMigratedSqlite({ foreignKeys: false }).close();

function fixture(plans: string[] = [], unseeded = false) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	if (!unseeded)
		sqlite.exec(`INSERT INTO tedis (id,organization_id,name,slug,status) VALUES ('worker-1','org-1','Orion','orion','active'),('worker-2','org-2','Lyra','lyra','active');
	INSERT INTO work_items(id,org_id,title,created_at,disposition,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES ('work-1','org-1','Scratch commitment','${after}','accepted','tedi','worker-1','test');`);
	const binding = createD1Facade({
		prepare(query) {
			expect((query.match(/\bUNION\b/gi) ?? []).length).toBeLessThan(4);
			plans.push(
				...sqlite
					.prepare(`EXPLAIN QUERY PLAN ${query}`)
					.all(...Array((query.match(/\?/g) ?? []).length).fill(null))
					.map((row) => String(row.detail)),
			);
			return sqlite.prepare(query);
		},
		exec: (query) => {
			sqlite.exec(query);
		},
	});
	return { sqlite, db: createDbClient(binding), binding };
}

describe("commitment wakes", () => {
	beforeEach(() => {
		vi.spyOn(Date, "now").mockReturnValue(Date.parse(through) + 30_000);
	});
	afterEach(() => vi.restoreAllMocks());
	it("creates one owner digest across Work and retries, preserves its answer, and allows the next UTC day", async () => {
		const { db, sqlite } = fixture([], true);
		sqlite.exec(`
		INSERT INTO organizations(id,name,slug,metadata) VALUES ('org-one','Example','example','{"delegatedApprovals":{"enabled":false,"leadAgents":{"human":"00000000-0000-4000-8000-000000000004"}}}');
		INSERT INTO external_agent_principals(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('00000000-0000-4000-8000-000000000004','org-one','lead','Lead','owner_user','human','user','human');
		INSERT INTO tedis(id,organization_id,name,slug,status,scope,owner_user_id)
		VALUES ('personal','org-one','Personal','personal','active','personal','human');
		INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,status)
		VALUES ('member','org-one','human','provider-user','human@example.test','active');
		INSERT INTO work_items(id,org_id,title,created_at,accepted_at,disposition,accountable_owner_type,accountable_owner_id,admission_spec_revision)
		VALUES ('idle','org-one','Repair service','2026-10-10T08:01:00.000Z','2026-10-10T08:01:00.000Z','accepted','user','human','fixture-v1'),
		('idle-two','org-one','Check result','2026-10-10T08:01:00.000Z','2026-10-10T08:01:00.000Z','accepted','user','human','fixture-v1'),
		('other-owner','org-one','Private to someone else','2026-10-10T08:01:00.000Z','2026-10-10T08:01:00.000Z','accepted','user','other','fixture-v1');
		`);
		const change = {
			key: "idle",
			orgId: "org-one",
			tediId: "personal",
			slug: "personal",
			kind: "work" as const,
			objectId: "idle",
			state: "idle",
			changedAt: through,
		};
		const ids = await Promise.all(
			["idle", "idle-two", "idle"].map((objectId) =>
				ensureCommitmentFollowup(db, { ...change, objectId }, through),
			),
		);
		expect(new Set(ids).size).toBe(1);
		const id = ids[0];
		const row = sqlite
			.prepare("SELECT * FROM work_interactions WHERE id=?")
			.get(id)!;
		expect(row).toMatchObject({
			kind: "coordination",
			target_type: "external_agent",
			target_id: "00000000-0000-4000-8000-000000000004",
		});
		expect(row.prompt).toContain("Repair service (/work/items/idle)");
		expect(row.prompt).toContain("Check result (/work/items/idle-two)");
		expect(row.prompt).not.toContain("Private to someone else");
		// A change to the context Work must not cancel a digest covering other Work.
		sqlite.exec(
			`UPDATE work_items SET disposition='completed' WHERE id='idle'`,
		);
		expect(await closeSettledCommitmentReminders(db, { now: through })).toEqual(
			[],
		);
		expect(
			await ensureCommitmentFollowup(
				db,
				{ ...change, objectId: "idle-two" },
				through,
			),
		).toBe(id);
		// Same-day retries cannot replace a closed digest, even for another Work.
		sqlite
			.prepare(
				"UPDATE work_interactions SET status='cancelled',cancelled_at=?,resolution_fence='cancel',version=version+1 WHERE id=?",
			)
			.run(through, id);
		expect(
			await ensureCommitmentFollowup(
				db,
				{ ...change, objectId: "idle-two" },
				through,
			),
		).toBe(id);
		expect(
			sqlite.prepare("SELECT status FROM work_interactions WHERE id=?").get(id)
				?.status,
		).toBe("cancelled");
		expect(
			await ensureCommitmentFollowup(
				db,
				{ ...change, objectId: "idle-two" },
				"2026-10-17T00:01:00.000Z",
			),
		).not.toBe(id);
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM work_interactions").get()?.n,
		).toBe(2);
	});

	it("keeps the initial failed scan boundary until a successful cron receipt", async () => {
		const { sqlite, db } = fixture();
		expect(await lastCommitmentWakeCheckpoint(db)).toBeNull();
		sqlite.exec(
			`INSERT INTO platform_cron_executions(id,schedule_id,cron,scheduled_at,started_at,status,affected_row_counts,created_at) VALUES ('tick-1','commitment-wakes','*/2 * * * *','${after}','${after}','failure','{}','${after}'),('tick-2','commitment-wakes','*/2 * * * *','${through}','${through}','running','{}','${through}')`,
		);
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(
			"2026-10-16T11:56:00.000Z",
		);
		sqlite.exec(
			"UPDATE platform_cron_executions SET status='success' WHERE id='tick-2'",
		);
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(after);
	});
	it("retains accepted windows on later failure and retries with the same delivery key", async () => {
		const { sqlite, db, binding } = fixture();
		await advanceCommitmentWakeCheckpoint(db, after);
		sqlite.exec(`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES
			('first','org-1','work-1','work.accepted','user','owner','${changedAt}'),
			('second','org-1','work-1','work.accepted','user','owner','2026-10-16T12:03:00.000Z')`);
		const keys: string[] = [];
		const fetch = vi.fn(async (request: Request) => {
			keys.push(
				((await request.json()) as { client_request_id: string })
					.client_request_id,
			);
			return keys.length === 2 || keys.length === 3
				? new Response("unavailable", { status: 503 })
				: Response.json({ run_id: "run-accepted", accepted: true });
		});
		const env = {
			DB: binding,
			ENVIRONMENT: "test",
			TEDI_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		const now = Date.parse("2026-10-16T12:06:30.000Z");
		await expect(dispatchCommitmentWakes(env, now)).rejects.toThrow();
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(
			"2026-10-16T12:06:00.000Z",
		);
		await dispatchCommitmentWakes(env, now);
		expect(keys[1]).toBe(keys[2]);
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(
			"2026-10-16T12:06:00.000Z",
		);
		// Health receipts cannot jump over replay progress.
		sqlite.exec(
			`INSERT INTO platform_cron_executions(id,schedule_id,cron,scheduled_at,started_at,status,affected_row_counts,created_at) VALUES ('healthy','commitment-wakes','*/2 * * * *','2026-10-19T12:00:00.000Z','${after}','success','{}','${after}')`,
		);
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(
			"2026-10-16T12:06:00.000Z",
		);
	});

	it("retains the window for an unacknowledged failure even with a foreign tenant receipt", async () => {
		const { sqlite, db, binding } = fixture();
		await advanceCommitmentWakeCheckpoint(db, after);
		sqlite.exec(
			`INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('changed','org-1','work-1','work.accepted','user','owner','${changedAt}')`,
		);
		const runId = buildRuntimeRunId({
			tediId: "worker-1",
			surface: "mcp",
			turnKey: `commitments:org-1:worker-1:${through}`,
		});
		await db.insert(tediRuntimeEvents).values({
			id: "foreign-receipt",
			organizationId: "org-2",
			tediId: "worker-1",
			kind: "run.failed",
			runId,
			runtimeBackend: "cloudflare-agents",
			createdAt: changedAt,
		});
		const fetch = vi.fn(async () =>
			Response.json({ run_id: runId, outcome: "failed" }, { status: 500 }),
		);
		await expect(
			dispatchCommitmentWakes(
				{
					DB: binding,
					ENVIRONMENT: "production",
					TEDI_SERVICE: { fetch },
				} as unknown as CloudflareEnv,
				Date.parse(through) + 30_000,
			),
		).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(through);
	});

	it("suppresses self writes, completed Work, unchanged records and foreign tenants", async () => {
		const { sqlite, db } = fixture();
		const event = sqlite.prepare(
			"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES (?,?,?,?,?,?,?)",
		);
		event.run(
			"event-1",
			"org-1",
			"work-1",
			"work.accepted",
			"user",
			"operator",
			changedAt,
		);
		event.run(
			"self",
			"org-1",
			"work-1",
			"work.specification_updated",
			"tedi",
			"worker-1",
			changedAt,
		);
		event.run(
			"foreign",
			"org-2",
			"work-1",
			"work.accepted",
			"user",
			"operator",
			changedAt,
		);
		let changes = await listCommitmentChanges(db, after, through, "production");
		expect(changes.map((change) => change.key)).toEqual(["work:event-1"]);
		expect(changes[0]?.tediId).toBe("worker-1");
		sqlite.exec("UPDATE work_items SET disposition='completed'");
		expect(
			await listCommitmentChanges(db, after, through, "production"),
		).toEqual([]);
	});
	it("isolates factory environments, requires a skill commitment, and avoids counting gadget runs twice", async () => {
		const { sqlite, db } = fixture();
		const insert = sqlite.prepare(
			"INSERT INTO skill_runs(id,organization_id,skill_id,tedi_id,workflow_instance_id,runtime_environment,status,completed_at,work_item_id) VALUES (?,'org-1','skill-1','worker-1',?,?,'completed',?,?)",
		);
		insert.run(
			"skill-prod",
			"workflow-prod",
			"production",
			changedAt,
			"work-1",
		);
		insert.run("skill-stage", "workflow-stage", "staging", changedAt, "work-1");
		insert.run(
			"skill-unlinked",
			"workflow-unlinked",
			"production",
			changedAt,
			null,
		);
		expect(
			(await listCommitmentChanges(db, after, through, "production")).map(
				(change) => change.objectId,
			),
		).toEqual(["skill-prod"]);
		sqlite.exec(
			`INSERT INTO os_gadget_executions(id,organization_id,workspace_id,gadget_id,status,granted_capabilities,policy_decision,tedi_id,created_by_kind,created_by_id,created_at,completed_at,runtime_environment,run_id) VALUES ('gadget-prod','org-1','workspace-1','gadget-1','completed','[]','{}','worker-1','user','operator','${after}','${changedAt}','production','skill-prod');`,
		);
		expect(
			(await listCommitmentChanges(db, after, through, "production")).map(
				(change) => change.objectId,
			),
		).toEqual(["gadget-prod"]);
		sqlite.exec(
			"UPDATE os_gadget_executions SET runtime_environment='staging'",
		);
		expect(
			(await listCommitmentChanges(db, after, through, "production")).map(
				(change) => change.objectId,
			),
		).toEqual(["skill-prod"]);
	});
});

describe("commitment wake coalescing", () => {
	const now = Date.parse(through) + 30_000;
	beforeEach(() => vi.spyOn(Date, "now").mockReturnValue(now));
	afterEach(() => vi.restoreAllMocks());

	async function setup(total = 1) {
		const f = fixture();
		await advanceCommitmentWakeCheckpoint(f.db, after);
		const insert = f.sqlite.prepare(
			"INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES (?,'org-1','work-1','work.accepted','user','owner',?)",
		);
		for (let i = 0; i < total; i++) insert.run(`change-${i}`, changedAt);
		const started = {
			id: "active-start",
			organizationId: "org-1",
			tediId: "worker-1",
			conversationId: "orion:commitments:worker-1",
			kind: "run.started" as const,
			runId: "previous-wake",
			runtimeBackend: "cloudflare-agents",
			createdAt: changedAt,
		};
		const fetch = vi.fn(async () =>
			Response.json({ accepted: true, run_id: "accepted" }),
		);
		const env = {
			DB: f.binding,
			ENVIRONMENT: "test",
			TEDI_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		return { ...f, started, fetch, env };
	}

	// A recent start is found in recent stores; an old one needs every store.
	it.each([
		["an old", changedAt],
		["a recent", new Date().toISOString()],
	])(
		"retains the checkpoint and page cursor behind %s unfinished run",
		async (_age, startedAt) => {
			const total = 1;
			const f = await setup(total);
			f.started.createdAt = startedAt;
			await f.db.insert(tediRuntimeEvents).values(f.started);
			const prepare = vi.spyOn(f.binding, "prepare");
			expect(await dispatchCommitmentWakes(f.env, now)).toMatchObject({
				deferred: 1,
				dispatched: 0,
				failed: 0,
			});
			// Start (twice when it is old) plus the terminal read.
			expect(
				prepare.mock.calls.filter(([query]) =>
					/from "tedi_runtime_events"/.test(query),
				),
			).toHaveLength(startedAt === changedAt ? 3 : 2);
			prepare.mockRestore();
			expect(f.fetch).not.toHaveBeenCalled();
			expect(await lastCommitmentWakeCheckpoint(f.db)).toBe(after);
			expect(await getCommitmentWakeCursor(f.db, after)).toBeNull();
			// A SQLite-form terminal timestamp still ends the run that started at an ISO time.
			await f.db.insert(tediRuntimeEvents).values({
				...f.started,
				id: "active-end",
				kind: "run.completed",
				createdAt: `${startedAt.slice(0, 10)} ${startedAt.slice(11, 19)}`,
			});
			expect(await dispatchCommitmentWakes(f.env, now)).toMatchObject({
				deferred: 0,
				dispatched: 1,
				observed: total,
			});
			expect(f.fetch).toHaveBeenCalledOnce();
			await dispatchCommitmentWakes(f.env, now);
			expect(await lastCommitmentWakeCheckpoint(f.db)).toBe(through);
		},
	);

	it("holds a wake until an hour after the tedi's last wake started, even once that run ended", async () => {
		const f = await setup();
		f.started.createdAt = new Date(
			now - MIN_COMMITMENT_WAKE_INTERVAL_MS + 60_000,
		).toISOString();
		await f.db
			.insert(tediRuntimeEvents)
			.values([
				f.started,
				{ ...f.started, id: "active-end", kind: "run.completed" },
			]);
		const spaced = (minWakeIntervalMs?: number) =>
			processCommitmentWakePage(f.env, now, { minWakeIntervalMs });
		expect(await spaced()).toMatchObject({ deferred: 1, dispatched: 0 });
		expect(f.fetch).not.toHaveBeenCalled();
		expect(await lastCommitmentWakeCheckpoint(f.db)).toBe(after);
		vi.spyOn(Date, "now").mockReturnValue(now + 120_000);
		expect(await spaced(MIN_COMMITMENT_WAKE_INTERVAL_MS)).toMatchObject({
			deferred: 0,
			dispatched: 1,
		});
	});

	it("defers instead of failing when the run-state read is unavailable", async () => {
		const f = await setup();
		const prepare = f.binding.prepare.bind(f.binding);
		vi.spyOn(f.binding, "prepare").mockImplementation((query: string) => {
			if (/from "tedi_runtime_events"/.test(query))
				throw new Error("D1_ERROR: D1 DB is overloaded. Too many requests");
			return prepare(query);
		});
		expect(await dispatchCommitmentWakes(f.env, now)).toMatchObject({
			deferred: 1,
			runStateUnavailable: 1,
			failed: 0,
		});
		expect(f.fetch).not.toHaveBeenCalled();
		expect(await lastCommitmentWakeCheckpoint(f.db)).toBe(after);
	});

	it.each([{ organizationId: "org-2" }])(
		"ignores unrelated terminal evidence %j",
		async (override) => {
			const f = await setup();
			await f.db.insert(tediRuntimeEvents).values([
				f.started,
				{
					...f.started,
					id: "unrelated-end",
					kind: "run.completed",
					...override,
				},
			]);
			expect(await dispatchCommitmentWakes(f.env, now)).toMatchObject({
				deferred: 1,
				dispatched: 0,
			});
			expect(f.fetch).not.toHaveBeenCalled();
			expect(await lastCommitmentWakeCheckpoint(f.db)).toBe(after);
		},
	);
});

describe("bounded commitment pages", () => {
	beforeEach(() =>
		vi.spyOn(Date, "now").mockReturnValue(Date.parse(through) + 30_000),
	);
	afterEach(() => vi.restoreAllMocks());
	it("continues to the other tedi when one wake fails and leaves the page retryable", async () => {
		const { sqlite, db, binding } = fixture();
		await advanceCommitmentWakeCheckpoint(db, after);
		sqlite.exec(`INSERT INTO work_items(id,org_id,title,created_at,disposition,accountable_owner_type,accountable_owner_id,admission_spec_revision) VALUES ('work-2','org-2','Other','${after}','accepted','tedi','worker-2','test');
	INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,occurred_at) VALUES ('a','org-1','work-1','work.accepted','user','owner','${changedAt}'),('b','org-2','work-2','work.accepted','user','owner','${changedAt}');`);
		const fetch = vi.fn(async (request: Request) =>
			request.headers.get("X-Tedix-Host")?.startsWith("orion.")
				? new Response("retry", { status: 503 })
				: Response.json({ run_id: "accepted", accepted: true }),
		);
		await expect(
			dispatchCommitmentWakes(
				{
					DB: binding,
					ENVIRONMENT: "test",
					TEDI_SERVICE: { fetch },
				} as unknown as CloudflareEnv,
				Date.parse(through) + 30_000,
			),
		).rejects.toThrow();
		expect(fetch).toHaveBeenCalledTimes(3);
		expect(await lastCommitmentWakeCheckpoint(db)).toBe(through);
		expect(await listCommitmentWakeRetryPages(db)).toHaveLength(1);
		await db.insert(tediRuntimeEvents).values({
			id: "successful-recipient",
			organizationId: "org-2",
			tediId: "worker-2",
			kind: "run.started",
			runId: buildRuntimeRunId({
				tediId: "worker-2",
				surface: "mcp",
				turnKey: `commitments:org-2:worker-2:${through}`,
			}),
			runtimeBackend: "cloudflare-agents",
			createdAt: changedAt,
		});
		fetch.mockImplementation(async () =>
			Response.json({ run_id: "recovered", accepted: true }),
		);
		await dispatchCommitmentWakes(
			{
				DB: binding,
				ENVIRONMENT: "test",
				TEDI_SERVICE: { fetch },
			} as unknown as CloudflareEnv,
			Date.parse(through) + 30_000,
		);
		expect(await listCommitmentWakeRetryPages(db)).toHaveLength(0);
		expect(fetch).toHaveBeenCalledTimes(4);
	});
});
