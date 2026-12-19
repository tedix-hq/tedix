import { describe, expect, it } from "vite-plus/test";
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
async function laneStateOf(
	db: DbQueryClient,
	orgId: string,
	attemptId: string,
	now: string,
) {
	return (
		(await readLaneStates(db, orgId, [attemptId], now)).get(attemptId) ?? null
	);
}
async function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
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
	await db.insert(workAttempts).values({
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
	});
	return { sqlite, db };
}

describe("server lane lifecycle", () => {
	it("detects a stopped lane with no local reporter, records once, and expires at 2N", async () => {
		const { db } = await fixture();
		expect(await recordStaleLanes(db, "2026-10-17T12:02:29.999Z")).toBe(0);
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
		expect(await notifyStoppedLanes(db, stale)).toBe(1);
		expect(await notifyStoppedLanes(db, stale)).toBe(0);
		expect((await sweepElapsedWorkAttempts(db, { now: expiry })).expired).toBe(
			1,
		);
		expect(await notifyStoppedLanes(db, expiry)).toBe(1);
		expect(await notifyStoppedLanes(db, expiry)).toBe(0);
		const notices = await db.select().from(workInteractions);
		expect(notices.map((n) => n.targetId)).toEqual(["agent", "agent"]);
		expect(notices.map((n) => n.metadata.laneLifecycle)).toMatchObject([
			{ state: "stale", recovery: { action: "automatic_retry_once" } },
			{ state: "failed", recovery: { action: "automatic_retry_once" } },
		]);
		expect(notices[0]?.prompt).toContain("Tedix is still checking the lease");
		expect((await db.select().from(workItems))[0]?.disposition).toBe(
			"accepted",
		);
	});
	it("reads the retry budget from the lane policy instead of a fixed two", async () => {
		const { db, sqlite } = await fixture();
		sqlite.exec("UPDATE work_items SET max_attempts=3");
		await sweepElapsedWorkAttempts(db, { now: expiry });
		expect(await notifyStoppedLanes(db, expiry)).toBe(1);
		const [notice] = await db.select().from(workInteractions);
		expect(notice?.metadata.laneLifecycle).toMatchObject({
			state: "failed",
			recovery: { action: "automatic_retry_once", maxAttempts: 3 },
		});
		expect(notice?.prompt).toContain("retry after backoff");
	});
	it("backs off repeated environment failures and holds only after task failures on the same revision", async () => {
		const { db, sqlite } = await fixture();
		sqlite.exec(`
			UPDATE work_items SET version=3;
			UPDATE work_attempts SET attempt_number=21, metadata='{"lane":true,"dispatchVersion":3}';
		`);
		await sweepElapsedWorkAttempts(db, { now: expiry });
		expect(await notifyStoppedLanes(db, expiry, { wholeLedger: true })).toBe(1);
		const [notice] = await db.select().from(workInteractions);
		expect(notice).toMatchObject({
			targetType: "external_agent",
			targetId: "agent",
			prompt: expect.stringContaining("Runner lost contact"),
		});
		const addFailure = (
			attemptNumber: number,
			version: number,
			failureSource: string,
		) =>
			db.insert(workAttempts).values({
				id: `run-${attemptNumber}`,
				orgId: "org-example",
				workItemId: "item",
				executorType: "external_agent",
				executorId: "agent",
				executorSessionId: "session",
				attemptNumber,
				startedAt: start,
				heartbeatAt: start,
				finishedAt: expiry,
				outcome: "failed",
				runtimeState: "failed",
				metadata: {
					lane: true,
					dispatchVersion: version,
					failureSource,
				},
			});
		const gate = async (now: string) => {
			const [row] = await db
				.select({
					available: workAttemptLimitAvailable(db).as("available"),
					wait: laneRetryBackoff(db, now).as("wait"),
				})
				.from(workItems);
			return { available: Boolean(row?.available), wait: row?.wait };
		};
		await addFailure(18, 2, "agent");
		expect(await gate(expiry)).toEqual({
			available: true,
			wait: expect.stringContaining("retry backoff"),
		});
		expect(await gate("2026-10-17T12:10:00.000Z")).toEqual({
			available: true,
			wait: null,
		});
		await addFailure(22, 3, "runner");
		expect(await gate("2026-10-17T12:10:00.000Z")).toEqual({
			available: true,
			wait: null,
		});
		await addFailure(23, 3, "runner");
		expect(await gate("2026-10-17T12:10:00.000Z")).toEqual({
			available: true,
			wait: expect.stringContaining("retry backoff"),
		});
		expect(await gate("2026-10-17T12:25:00.000Z")).toEqual({
			available: true,
			wait: null,
		});
		await addFailure(24, 3, "agent");
		expect((await gate("2026-10-17T13:00:00.000Z")).available).toBe(true);
		await addFailure(25, 3, "agent");
		expect((await gate("2026-10-17T13:00:00.000Z")).available).toBe(false);
		sqlite.exec("UPDATE work_items SET version=4");
		expect(await gate(expiry)).toEqual({ available: true, wait: null });
	});
	it("allows immediate failover on the first quota refusal and backs off a repeat", async () => {
		const { db, sqlite } = await fixture();
		const gate = async () => {
			const [row] = await db
				.select({
					available: workAttemptLimitAvailable(db).as("available"),
					wait: laneRetryBackoff(db, expiry).as("wait"),
				})
				.from(workItems);
			return { available: Boolean(row?.available), wait: row?.wait };
		};
		const failWith = (refused: boolean) =>
			sqlite.exec(`
				UPDATE work_items SET version=3, dispatch_state='ready';
				UPDATE work_attempts SET outcome='failed', runtime_state='failed',
					finished_at='${expiry}', metadata='{"lane":true,"dispatchVersion":3,"failureSource":"agent","routing":{"capacityRefused":${refused}}}';
			`);
		failWith(false);
		expect((await gate()).wait).toEqual(expect.stringContaining("backoff"));
		failWith(true);
		expect(await gate()).toEqual({ available: true, wait: null });
		const [first] = await db.select().from(workAttempts);
		await db.insert(workAttempts).values({
			...first!,
			id: "second-refusal",
			attemptNumber: 2,
		});
		expect(await gate()).toEqual({
			available: true,
			wait: expect.stringContaining("provider_quota"),
		});
	});
	it("reoffers elapsed leases and counts only current revision grants for a task failure", async () => {
		const { db, sqlite } = await fixture();
		try {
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
			const blocked = {
				data: [],
				attemptLimitBlockers: [
					{
						workItemId: "item",
						detail: expect.stringContaining(
							"Evidence: Attempt attempt. Decision needed:",
						),
					},
				],
			};
			expect(await read()).toMatchObject({
				data: [{ workItem: { id: "item" } }],
				attemptLimitBlockers: [],
			});
			expect((await dispatch(expiry)).data).toEqual([]);
			expect(await dispatch(now)).toMatchObject({
				data: [{ id: "item", version: 3, attemptGrantCount: 0 }],
			});

			await sweepElapsedWorkAttempts(db, { now });
			expect((await dispatch(now)).data.map((item) => item.id)).toEqual([
				"item",
			]);
			expect(await read()).toMatchObject({
				data: [{ workItem: { id: "item" } }],
				attemptLimitBlockers: [],
			});
			sqlite.exec(`
				UPDATE work_attempts SET outcome='failed', runtime_state='failed', finished_at='${expiry}',
					metadata='{"dispatchVersion":3,"failureSource":"agent"}';
				UPDATE work_items SET dispatch_state='held';
				INSERT INTO work_events(id,org_id,work_item_id,event_type,actor_type,actor_id,payload,occurred_at)
				VALUES('old-grant','org-example','item','lane.attempt_granted','user','user-example',
					'{"workItemVersion":2}','${now}');
			`);
			expect(await read()).toMatchObject(blocked);

			await grantLaneAttempt(db, {
				orgId: "org-example",
				workItemId: "item",
				attemptId: "attempt",
				expectedWorkItemVersion: 3,
				actor: { type: "user", id: "user-example" },
				reason: "Test a grant on the current revision",
				now,
			});
			expect((await read()).data).toEqual([]);
			sqlite.exec("UPDATE work_items SET dispatch_state='ready'");
			expect(await dispatch(now)).toMatchObject({
				data: [{ id: "item", version: 3, attemptGrantCount: 1 }],
			});
			expect(await read()).toMatchObject({
				data: [{ workItem: { id: "item" } }],
				attemptLimitBlockers: [],
			});
		} finally {
			sqlite.close();
		}
	});
	it("does not notify a recovered heartbeat and can detect its next lapse", async () => {
		const { db, sqlite } = await fixture();
		await recordStaleLanes(db, stale);
		sqlite.exec(
			"UPDATE work_attempts SET heartbeat_at='2026-10-17T12:03:00.000Z', expires_at='2026-10-17T12:08:00.000Z'",
		);
		expect(await notifyStoppedLanes(db, stale)).toBe(0);
		expect(await recordStaleLanes(db, "2026-10-17T12:05:29.999Z")).toBe(0);
		expect(await recordStaleLanes(db, "2026-10-17T12:05:30.000Z")).toBe(1);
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
			"UPDATE external_agent_principals SET organization_id='org-example'; UPDATE work_attempts SET runtime_state='expired',outcome='expired',finished_at='2026-10-17T12:05:00.000Z'",
		);
		await db.insert(workAttempts).values({
			id: "successor",
			orgId: "org-example",
			workItemId: "item",
			executorType: "external_agent",
			executorId: "agent",
			executorSessionId: "new-session",
			externalSessionKey: "codex:new",
			attemptNumber: 2,
			startedAt: expiry,
			heartbeatAt: expiry,
			expiresAt: "2026-10-17T12:10:00.000Z",
			metadata: { lane: true },
		});
		expect(await notifyStoppedLanes(db, expiry)).toBe(0);
	});
});

it("derives lane state from canonical time, asks and the owner's ledger", async () => {
	const { db, sqlite } = await fixture();
	sqlite.exec(
		"INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES('member','org-example','subject','user-example','user@example.test','active')",
	);
	expect(await laneStateOf(db, "other-org", "attempt", start)).toBeNull();
	expect(await laneStateOf(db, "org-example", "attempt", start)).toBe("ready");
	expect(await laneStateOf(db, "org-example", "attempt", stale)).toBe("stale");
	expect(await laneStateOf(db, "org-example", "attempt", expiry)).toBe(
		"failed",
	);
	await db.insert(workInteractions).values({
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
	expect(await laneStateOf(db, "org-example", "attempt", start)).toBe(
		"needs-human",
	);
	sqlite.exec("UPDATE work_interactions SET status='resolved'");
	await db.insert(agentSessionRequests).values({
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
	expect(await laneStateOf(db, "org-example", "attempt", start)).toBe("ready");
	sqlite.exec("UPDATE agent_session_requests SET user_id='user-example'");
	expect(await laneStateOf(db, "org-example", "attempt", start)).toBe(
		"blocked",
	);
	sqlite.exec(
		"UPDATE agent_session_requests SET status='done'; UPDATE work_attempts SET runtime_state='finished',outcome='succeeded',finished_at='2026-10-17T12:01:00.000Z'",
	);
	expect(await laneStateOf(db, "org-example", "attempt", expiry)).toBe("done");
});

it.each(["active", "retired", "foreign"])(
	"routes lane repair to an eligible steward, preserving fallback for %s",
	async (state) => {
		const { db, sqlite } = await fixture();
		sqlite.exec(
			`INSERT INTO tedis(id,organization_id,name,slug,status,retired_at) VALUES ('repair-owner','${state === "foreign" ? "foreign-org" : "org-example"}','Repair','repair','active',${state === "retired" ? "'2026-10-16T00:00:00Z'" : "NULL"}); UPDATE work_items SET steward_type='tedi',steward_id='repair-owner'`,
		);
		await recordStaleLanes(db, stale);
		expect(await notifyStoppedLanes(db, stale)).toBe(1);
		const [notice] = await db.select().from(workInteractions);
		expect(notice).toMatchObject({
			targetType: state === "active" ? "tedi" : "external_agent",
			targetId: state === "active" ? "repair-owner" : "agent",
			dueAt: "2026-10-17T13:02:30.000Z",
		});
		expect(notice?.metadata.reason).toContain("machine investigation");
		expect(notice?.metadata.evidenceRefs).toEqual(["/work/items/item"]);
	},
);
