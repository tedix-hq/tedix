import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import type { DbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { workInteractions } from "../../schema/work-interactions";
import { readLaneStates, recordStaleLanes } from "./lane-state";
import { notifyStoppedLanes } from "./lane-stop-notices";
import { agentSessionRequests } from "../../schema/agent-session-requests";
import { sweepElapsedWorkAttempts } from "@tedix/db/queries/work-items/attempt-expiry";
import { laneRetryBackoff, workAttemptLimitAvailable } from "./attempt-limit";
import { grantLaneAttempt } from "./lane-attempt-grants";
import { listReadyWork } from "./scheduler";
import { listWorkItemsPage } from "@tedix/db/queries/work-items/work-item-lists";

const start = "2026-10-17T12:00:00.000Z";
const stale = "2026-10-17T12:02:30.000Z";
const expiry = "2026-10-17T12:05:00.000Z";
const initialAttempt = {
	id: "attempt",
	orgId: "org-example",
	workItemId: "item",
	executorType: "external_agent",
	executorId: "agent",
	executorSessionId: "session",
	externalSessionKey: "codex:example",
	attemptNumber: 1,
	startedAt: start,
	heartbeatAt: start,
	expiresAt: expiry,
	metadata: { lane: true },
} satisfies typeof workAttempts.$inferInsert;

async function retryGate(db: DbQueryClient, now: string) {
	const [row] = await db
		.select({
			available: workAttemptLimitAvailable(db).as("available"),
			wait: laneRetryBackoff(db, now).as("wait"),
		})
		.from(coreTable(db, workItems));
	return { available: Boolean(row?.available), wait: row?.wait };
}

async function postgresFixture(version = 1) {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-example','Example','example'), ('foreign-org','Foreign','foreign');
		INSERT INTO users (id,email) VALUES ('user-example','user@example.test'), ('other-user','other@example.test');
		INSERT INTO projects (id,org_id,key,name,created_at)
		VALUES ('project','org-example','P','Project','${start}');
		INSERT INTO work_items
			(id,org_id,title,disposition,executor_type,dispatch_state,project_id,admission_spec_revision,created_at,version)
		VALUES ('item','org-example','Improve search','accepted','external_agent','ready','project','test','${start}',${version});
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('agent','org-example','agent','Worker','owner_user','user-example','user','user-example');
		INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES ('session','org-example','agent','codex:example','codex','1','fixture','fixture','1','verified','${start}','${start}');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
		VALUES ('admission','org-example','item',${version},'test','external_agent','agent','session','codex:example','admitted','${start}','${expiry}','${start}');
	`);
	await db.insert(coreTable(db, workAttempts)).values({
		...initialAttempt,
		admissionId: "admission",
		runtimeState: "running",
	});
	return { db, engine };
}

/** Seeds write Attempt history directly; admission is not under test. */
async function historyFixture(version?: number) {
	const fixture = await postgresFixture(version);
	await fixture.engine.exec(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard, DISABLE TRIGGER work_attempt_admission_update_guard",
	);
	return fixture;
}

describe("server lane lifecycle", () => {
	it("detects a stopped lane with no local reporter, records once, and expires at 2N", async () => {
		const { db, engine } = await postgresFixture();
		await engine.exec("UPDATE work_items SET max_attempts=3");
		expect(
			await recordStaleLanes(db, stale, {
				orgId: "org-example",
				ids: [
					"attempt",
					...Array.from({ length: 150 }, (_, i) => `absent-${i}`),
				],
			}),
		).toBe(1);
		expect(await recordStaleLanes(db, stale)).toBe(0);
		await notifyStoppedLanes(db, stale);
		expect((await sweepElapsedWorkAttempts(db, { now: expiry })).expired).toBe(
			1,
		);
		await notifyStoppedLanes(db, expiry);
		const notices = await db.select().from(coreTable(db, workInteractions));
		expect(notices).toMatchObject([
			{ targetId: "agent", metadata: { laneLifecycle: { state: "stale" } } },
			{
				targetId: "agent",
				metadata: {
					laneLifecycle: {
						state: "failed",
						recovery: { action: "automatic_retry_once", maxAttempts: 3 },
					},
				},
			},
		]);
		expect(
			(await db.select().from(coreTable(db, workItems)))[0]?.disposition,
		).toBe("accepted");
	});
	it("backs off repeated environment failures and holds only after task failures on the same revision", async () => {
		const { db, engine } = await historyFixture(3);
		await engine.exec(`
			UPDATE work_attempts SET attempt_number=21, metadata='{"lane":true,"dispatchVersion":3}';
		`);
		await sweepElapsedWorkAttempts(db, { now: expiry });
		const addFailure = (
			attemptNumber: number,
			version: number,
			failureSource: string,
		) =>
			db.insert(coreTable(db, workAttempts)).values({
				...initialAttempt,
				id: `run-${attemptNumber}`,
				attemptNumber,
				finishedAt: expiry,
				outcome: "failed",
				runtimeState: "failed",
				metadata: {
					lane: true,
					dispatchVersion: version,
					failureSource,
				},
			});
		await addFailure(18, 2, "agent");
		const afterLeaseBackoff = "2026-10-17T12:10:00.000Z";
		await addFailure(22, 3, "runner");
		expect((await retryGate(db, afterLeaseBackoff)).wait).toBeNull();
		await addFailure(23, 3, "runner");
		expect(await retryGate(db, afterLeaseBackoff)).toEqual({
			available: true,
			wait: expect.stringContaining("retry backoff"),
		});
		expect((await retryGate(db, "2026-10-17T12:25:00.000Z")).wait).toBeNull();
		const afterBackoff = "2026-10-17T13:00:00.000Z";
		await addFailure(24, 3, "agent");
		expect((await retryGate(db, afterBackoff)).available).toBe(true);
		await addFailure(25, 3, "agent");
		expect((await retryGate(db, afterBackoff)).available).toBe(false);
		await engine.exec("UPDATE work_items SET version=4");
		expect(await retryGate(db, expiry)).toEqual({
			available: true,
			wait: null,
		});
	});
	it("allows immediate failover on the first quota refusal and backs off a repeat", async () => {
		const ordinaryFailure = await postgresFixture();
		const failAttempt = (
			engine: Awaited<ReturnType<typeof postgresFixture>>["engine"],
			id: string,
			capacityRefused: boolean,
		) =>
			engine.query(
				`UPDATE work_attempts SET outcome='failed', runtime_state='failed',
					finished_at=$2, metadata=$3::jsonb, version=version+1 WHERE id=$1`,
				[
					id,
					expiry,
					{
						lane: true,
						dispatchVersion: 1,
						failureSource: "agent",
						routing: { capacityRefused },
					},
				],
			);
		await failAttempt(ordinaryFailure.engine, "attempt", false);
		expect((await retryGate(ordinaryFailure.db, expiry)).wait).toContain(
			"backoff",
		);
		const { db, engine } = await postgresFixture();
		await failAttempt(engine, "attempt", true);
		expect(await retryGate(db, expiry)).toEqual({
			available: true,
			wait: null,
		});
		const retryExpiry = "2026-10-17T12:10:00.000Z";
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
			SELECT 'retry-admission',org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,$1,$2,$1
			FROM work_admissions WHERE id='admission'`,
			[expiry, retryExpiry],
		);
		await db.insert(coreTable(db, workAttempts)).values({
			...initialAttempt,
			id: "second-refusal",
			admissionId: "retry-admission",
			attemptNumber: 2,
			startedAt: expiry,
			heartbeatAt: expiry,
			expiresAt: retryExpiry,
			runtimeState: "running",
		});
		await failAttempt(engine, "second-refusal", true);
		expect(await retryGate(db, expiry)).toEqual({
			available: true,
			wait: expect.stringContaining("provider_quota"),
		});
	});
	it("reoffers elapsed leases and counts only current revision grants for a task failure", async () => {
		const { db, engine } = await historyFixture(3);
		await engine.exec(`
			INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org-example','Tedi','tedi');
			UPDATE work_items SET max_attempts=1, work_class='hygiene',
				purpose_exception_expires_at='2026-10-25T00:00:00.000Z';
			UPDATE work_attempts SET metadata='{"dispatchVersion":3}';
		`);
		const now = "2026-10-17T13:00:00.000Z";
		const dispatch = (at: string) =>
			listWorkItemsPage(db, {
				orgId: "org-example",
				executorType: "external_agent",
				dispatchReadyOnly: true,
				now: at,
			});
		const read = () =>
			listReadyWork(db, {
				orgId: "org-example",
				executorType: "tedi",
				executorId: "tedi",
				now,
			});
		expect((await dispatch(expiry)).data).toEqual([]);
		expect(await dispatch(now)).toMatchObject({
			data: [{ id: "item", version: 3, attemptGrantCount: 0 }],
		});

		await sweepElapsedWorkAttempts(db, { now });
		expect((await dispatch(now)).data.map((item) => item.id)).toEqual(["item"]);
		await engine.exec(`
			UPDATE work_attempts SET outcome='failed', runtime_state='failed', finished_at='${expiry}',
				metadata='{"dispatchVersion":3,"failureSource":"agent"}';
			UPDATE work_items SET dispatch_state='held';
			INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at)
			VALUES('old-grant','org-example','item','lane.attempt_granted','user','user-example',
				'{"workItemVersion":2}','${now}');
		`);
		expect(await read()).toMatchObject({
			data: [],
			attemptLimitBlockers: [{ workItemId: "item" }],
		});

		await grantLaneAttempt(db, {
			orgId: "org-example",
			workItemId: "item",
			attemptId: "attempt",
			expectedWorkItemVersion: 3,
			actor: { type: "user", id: "user-example" },
			reason: "Test a grant on the current revision",
			now,
		});
		await engine.exec("UPDATE work_items SET dispatch_state='ready'");
		expect(await dispatch(now)).toMatchObject({
			data: [{ id: "item", version: 3, attemptGrantCount: 1 }],
		});
		expect(await read()).toMatchObject({
			data: [{ workItem: { id: "item" } }],
			attemptLimitBlockers: [],
		});
	});
	it("does not notify a recovered heartbeat and can detect its next lapse", async () => {
		const { db, engine } = await postgresFixture();
		await recordStaleLanes(db, stale);
		await engine.exec(
			"UPDATE work_attempts SET heartbeat_at='2026-10-17T12:03:00.000Z', expires_at='2026-10-17T12:08:00.000Z', version=version+1",
		);
		expect(await notifyStoppedLanes(db, stale)).toBe(0);
		await recordStaleLanes(db, "2026-10-17T12:05:30.000Z");
		expect(await notifyStoppedLanes(db, "2026-10-17T12:05:30.000Z")).toBe(1);
	});
	it("retries a failed notice and drains 150 stops in event sequence order", async () => {
		const { db, engine } = await historyFixture();
		await recordStaleLanes(db, stale);
		expect(await notifyStoppedLanes(db, stale)).toBe(1);
		await engine.exec(`
			INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at)
			SELECT 'item-'||n,'org-example','Burst','accepted','test','${start}' FROM generate_series(1,150) n;
			INSERT INTO work_attempts (id,org_id,work_item_id,attempt_number,executor_type,executor_id,executor_session_id,external_session_key,runtime_state,outcome,started_at,heartbeat_at,expires_at,finished_at,metadata)
			SELECT 'attempt-'||n,'org-example','item-'||n,1,'external_agent','agent','session-'||n,'codex:'||n,'expired','expired','${start}','${start}','${expiry}','${expiry}','{"lane":true}'
			FROM generate_series(1,150) n;
			INSERT INTO work_events (id,org_id,work_item_id,attempt_id,event_type,actor_type,actor_id,occurred_at)
			SELECT 'stop-'||n,'org-example','item-'||n,'attempt-'||n,'attempt.expired','system','tedix','${expiry}'
			FROM generate_series(1,150) n ORDER BY n;
			ALTER TABLE work_interactions ADD COLUMN notice_order bigint GENERATED ALWAYS AS IDENTITY,
				ADD CONSTRAINT reject_first_notice CHECK (id <> 'stop-1');
		`);
		const notices = async () =>
			(
				await engine.query(
					"SELECT id FROM work_interactions WHERE id LIKE 'stop-%' ORDER BY notice_order",
				)
			).rows.map((row) => row.id);
		await expect(notifyStoppedLanes(db, expiry)).rejects.toMatchObject({
			cause: { constraint: "reject_first_notice" },
		});
		expect(await notices()).toEqual([]);
		await engine.exec(
			"ALTER TABLE work_interactions DROP CONSTRAINT reject_first_notice",
		);
		const expected = Array.from({ length: 150 }, (_, i) => `stop-${i + 1}`);
		expect(await notifyStoppedLanes(db, expiry)).toBe(100);
		expect(await notices()).toEqual(expected.slice(0, 100));
		expect(await notifyStoppedLanes(db, expiry)).toBe(50);
		expect(await notices()).toEqual(expected);
		expect(await notifyStoppedLanes(db, expiry)).toBe(0);
	});

	it("replays reopened and reactivated lanes for their own organizations without rewinding", async () => {
		const { db, engine } = await historyFixture();
		await engine.exec(`
			INSERT INTO external_agent_principals
				(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('foreign-agent','foreign-org','agent','Worker','owner_user','other-user','user','other-user');
			INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at)
			VALUES ('foreign-item','foreign-org','Foreign','accepted','test','${start}');
		`);
		await db.insert(coreTable(db, workAttempts)).values({
			...initialAttempt,
			id: "foreign-attempt",
			orgId: "foreign-org",
			workItemId: "foreign-item",
			executorId: "foreign-agent",
			executorSessionId: "foreign-session",
			externalSessionKey: "codex:foreign",
		});
		expect(await recordStaleLanes(db, stale)).toBe(2);
		await engine.exec(`
			UPDATE work_items SET disposition='cancelled' WHERE id='item';
			UPDATE external_agent_principals SET status='suspended' WHERE id='foreign-agent';
		`);
		expect(await notifyStoppedLanes(db, stale)).toBe(0);
		await engine.exec(`
			UPDATE work_items SET disposition='accepted' WHERE id='item';
			UPDATE external_agent_principals SET status='active' WHERE id='foreign-agent';
			INSERT INTO work_items (id,org_id,title,disposition,admission_spec_revision,created_at)
			VALUES ('new','org-example','New','accepted','test','${start}');
		`);
		await db.insert(coreTable(db, workAttempts)).values({
			...initialAttempt,
			id: "new-attempt",
			workItemId: "new",
			executorSessionId: "new-session",
			externalSessionKey: "codex:new",
		});
		expect(await recordStaleLanes(db, stale)).toBe(1);
		expect(await notifyStoppedLanes(db, stale)).toBe(1);
		const checkpoint = async () =>
			(
				await engine.query(
					"SELECT through FROM platform_cron_checkpoints WHERE schedule_id='stopped-lane-notices'",
				)
			).rows[0]?.through;
		const advanced = await checkpoint();
		expect(advanced).toBe(
			(
				await engine.query(
					"SELECT sequence::text FROM work_events WHERE attempt_id='new-attempt' AND event_type='lane.stale'",
				)
			).rows[0]!.sequence,
		);
		expect(await notifyStoppedLanes(db, stale, { wholeLedger: true })).toBe(2);
		expect(await checkpoint()).toBe(advanced);
		expect(
			(
				await engine.query(
					"SELECT work_item_id,org_id,target_id FROM work_interactions ORDER BY work_item_id",
				)
			).rows,
		).toEqual([
			{
				work_item_id: "foreign-item",
				org_id: "foreign-org",
				target_id: "foreign-agent",
			},
			{ work_item_id: "item", org_id: "org-example", target_id: "agent" },
			{ work_item_id: "new", org_id: "org-example", target_id: "agent" },
		]);
	});
	it("does not route a foreign principal or a superseded lane to the owner", async () => {
		const { db, engine } = await historyFixture();
		await recordStaleLanes(db, stale);
		await engine.exec(`
			INSERT INTO external_agent_principals
				(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
			VALUES ('foreign-agent','foreign-org','agent','Worker','owner_user','user-example','user','user-example');
			UPDATE work_attempts SET executor_id='foreign-agent';
		`);
		expect(await notifyStoppedLanes(db, stale)).toBe(0);
		await engine.exec("UPDATE work_attempts SET executor_id='agent'");
		expect((await sweepElapsedWorkAttempts(db, { now: expiry })).expired).toBe(
			1,
		);
		await db.insert(coreTable(db, workAttempts)).values({
			...initialAttempt,
			id: "successor",
			executorSessionId: "new-session",
			externalSessionKey: "codex:new",
			attemptNumber: 2,
			startedAt: expiry,
			heartbeatAt: expiry,
			expiresAt: "2026-10-17T12:10:00.000Z",
		});
		expect(await notifyStoppedLanes(db, expiry)).toBe(0);
	});
});

it("derives lane state from canonical time, asks and the owner's ledger", async () => {
	const { db, engine } = await postgresFixture();
	const stateAt = async (now: string, orgId = initialAttempt.orgId) =>
		(await readLaneStates(db, orgId, [initialAttempt.id], now)).get(
			initialAttempt.id,
		);
	await engine.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member','org-example','subject','user-example','user@example.test','active')",
	);
	expect(await stateAt(start, "other-org")).toBeUndefined();
	expect(await stateAt(stale)).toBe("stale");
	expect(await stateAt(expiry)).toBe("failed");
	await db.insert(coreTable(db, workInteractions)).values({
		id: "ask",
		orgId: "org-example",
		workItemId: "item",
		kind: "question",
		subject: "Choose",
		prompt: "Choose a release window",
		creatorType: "system",
		creatorId: "tedix",
		targetType: "user",
		targetId: "user-example",
		createdAt: start,
	});
	expect(await stateAt(start)).toBe("needs-human");
	await engine.exec(`INSERT INTO work_interaction_responses
			(id,org_id,interaction_id,resolved_request_version,resolution_fence,responder_type,responder_id,body,response_kind,resolves_request,responded_at)
		VALUES ('reply','org-example','ask',2,'reply','user','user-example','Proceed','answer',true,'2026-10-17T12:00:00.000Z')`);
	await db.insert(coreTable(db, agentSessionRequests)).values({
		id: "request",
		organizationId: "org-example",
		userId: "other-user",
		harness: "codex",
		sessionKey: "example",
		projectId: "project",
		kind: "request",
		text: "Check search",
		status: "waiting_on_user",
		sourceAt: start,
		sourceKey: "example-message",
		statusChangedAt: start,
	});
	expect(await stateAt(start)).toBe("ready");
	await engine.exec("UPDATE agent_session_requests SET user_id='user-example'");
	expect(await stateAt(start)).toBe("blocked");
	await engine.exec(
		"UPDATE agent_session_requests SET status='done'; UPDATE work_attempts SET runtime_state='finished',outcome='succeeded',finished_at='2026-10-17T12:01:00.000Z',version=version+1",
	);
	expect(await stateAt(expiry)).toBe("done");
});

it.each(["active", "retired", "foreign"])(
	"routes lane repair to an eligible steward, preserving fallback for %s",
	async (state) => {
		const { db, engine } = await postgresFixture();
		await engine.exec(
			`INSERT INTO tedis(id,organization_id,name,slug,status,retired_at) VALUES ('repair-owner','${state === "foreign" ? "foreign-org" : "org-example"}','Repair','repair','active',${state === "retired" ? "'2026-10-16T00:00:00Z'" : "NULL"}); UPDATE work_items SET steward_type='tedi',steward_id='repair-owner'`,
		);
		await recordStaleLanes(db, stale);
		await notifyStoppedLanes(db, stale);
		const [notice] = await db.select().from(coreTable(db, workInteractions));
		expect(notice).toMatchObject({
			targetType: state === "active" ? "tedi" : "external_agent",
			targetId: state === "active" ? "repair-owner" : "agent",
		});
	},
);
