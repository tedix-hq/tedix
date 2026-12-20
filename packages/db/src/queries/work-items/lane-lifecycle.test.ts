import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createMigratedPostgres } from "../../test/test-postgres";
import type { DbQueryClient } from "../../query-client";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { workAttempts } from "../../schema/work-attempts";
import { workItems } from "../../schema/work-items";
import { workInteractions } from "../../schema/work-interactions";
import { externalAgentPrincipals } from "../../schema/external-agent-identity";
import {
	recordStaleLanes,
	notifyStoppedLanes,
	readLaneStates,
} from "./lane-lifecycle";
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

async function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	// Seeds write and move Attempts and asks directly; admission, sessions and
	// ask resolution are outside this suite.
	for (const trigger of [
		"work_attempt_admission_insert_guard",
		"work_attempt_admission_update_guard",
		"work_interaction_update_guard",
	])
		sqlite.exec(`DROP TRIGGER ${trigger}`);
	const db = createDbQueryClient(createD1Facade(sqlite));
	await db.insert(workItems).values({
		id: "item",
		orgId: "org-example",
		title: "Improve search",
		disposition: "accepted",
		executorType: "external_agent",
		dispatchState: "ready",
		projectId: "project",
		admissionSpecRevision: "test",
		createdAt: start,
	});
	await db.insert(externalAgentPrincipals).values({
		id: "agent",
		organizationId: "org-example",
		key: "agent",
		displayName: "Worker",
		credentialBindingType: "owner_user",
		credentialBindingId: "user-example",
		createdByType: "user",
		createdById: "user-example",
	});
	await db.insert(workAttempts).values(initialAttempt);
	return { sqlite, db };
}

async function postgresFixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-example','Example','example'), ('foreign-org','Foreign','foreign');
		INSERT INTO users (id,email) VALUES ('user-example','user@example.test'), ('other-user','other@example.test');
		INSERT INTO projects (id,org_id,key,name,created_at)
		VALUES ('project','org-example','P','Project','${start}');
		INSERT INTO work_items
			(id,org_id,title,disposition,executor_type,dispatch_state,project_id,admission_spec_revision,created_at)
		VALUES ('item','org-example','Improve search','accepted','external_agent','ready','project','test','${start}');
		INSERT INTO external_agent_principals
			(id,organization_id,key,display_name,credential_binding_type,credential_binding_id,created_by_type,created_by_id)
		VALUES ('agent','org-example','agent','Worker','owner_user','user-example','user','user-example');
		INSERT INTO external_agent_sessions
			(id,organization_id,principal_id,external_session_key,harness,harness_version,model_provider,model_id,model_version,identity_source,started_at,last_seen_at)
		VALUES ('session','org-example','agent','codex:example','codex','1','fixture','fixture','1','verified','${start}','${start}');
		INSERT INTO work_admissions
			(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,executor_session_id,external_session_key,decision,decided_at,expires_at,created_at)
		VALUES ('admission','org-example','item',1,'test','external_agent','agent','session','codex:example','admitted','${start}','${expiry}','${start}');
	`);
	await db.insert(coreTable(db, workAttempts)).values({
		...initialAttempt,
		admissionId: "admission",
		runtimeState: "running",
	});
	return { db, engine };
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
		const { db, sqlite } = await fixture();
		sqlite.exec(`
			UPDATE work_items SET version=3;
			UPDATE work_attempts SET attempt_number=21, metadata='{"lane":true,"dispatchVersion":3}';
		`);
		await sweepElapsedWorkAttempts(db, { now: expiry });
		const addFailure = (
			attemptNumber: number,
			version: number,
			failureSource: string,
		) =>
			db.insert(workAttempts).values({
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
		sqlite.exec("UPDATE work_items SET version=4");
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
		const { db, sqlite } = await fixture();
		sqlite.exec(`
			INSERT INTO tedis(id,organization_id,name,slug) VALUES('tedi','org-example','Tedi','tedi');
			UPDATE work_items SET version=3, max_attempts=1, work_class='hygiene',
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
		sqlite.exec(`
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
		sqlite.exec("UPDATE work_items SET dispatch_state='ready'");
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
	it("does not route a foreign principal or a superseded lane to the owner", async () => {
		const { db, sqlite } = await fixture();
		await recordStaleLanes(db, stale);
		sqlite.exec(
			"UPDATE external_agent_principals SET organization_id='foreign-org'",
		);
		expect(await notifyStoppedLanes(db, stale)).toBe(0);
		sqlite.exec(
			"UPDATE external_agent_principals SET organization_id='org-example'",
		);
		expect((await sweepElapsedWorkAttempts(db, { now: expiry })).expired).toBe(
			1,
		);
		await db.insert(workAttempts).values({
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
