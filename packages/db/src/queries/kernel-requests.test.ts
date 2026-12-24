import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { renderLogsDbSchema } from "../../scripts/logs-db-schema";
import { coreTable, postgresClientView } from "../core-store/client";
import { configureLogStore } from "../log-stores";
import { kernelRequests } from "../schema/kernel-requests";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createDbQueryClient } from "../query-client";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getKernelRequest,
	listKernelRequestEvents,
	receiveKernelRequest,
} from "./kernel-requests/requests";
import {
	listDueKernelRequestsWithHomeRuns,
	listDueKernelRequestOrganizations,
} from "./kernel-requests/scheduling";
import {
	transitionKernelRequest,
	transitionKernelRequests,
} from "./kernel-requests/transitions";

const now = "2026-10-17T10:00:00.000Z";
const later = "2026-10-18T10:00:00.000Z";
async function fixture(onQuery?: (sql: string, params: unknown[]) => void) {
	const { db, engine, close } = await createMigratedPostgres(onQuery);
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org-example','Example','example'),('org-other','Other','other');
		INSERT INTO users(id,email) VALUES ('user-ada','ada@example.test');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES ('example','org-example','Worker','worker');
	`);
	return { db, engine };
}
const scope = {
	organizationId: "org-example",
	ownerUserId: "user-ada",
	id: "request-one",
};
const snapshot = {
	state: "received" as const,
	workItemId: null,
	attemptId: null,
	briefRevision: 0,
	checks: [],
	acceptanceKey: null,
	observations: [],
	outcome: null,
	delivery: null,
	learning: null,
};
const intake = {
	...scope,
	sourceKind: "home" as const,
	sourceId: "run-one",
	conversationId: "conversation-one",
	snapshot,
	nextOwner: "kernel",
	nextAction: "file",
	nextDueAt: now,
	lastEventId: "received-one",
	createdAt: now,
	updatedAt: now,
};
const transition = {
	...scope,
	expectedVersion: 1,
	eventId: "filed-one",
	snapshot: { ...snapshot, state: "filed" as const, workItemId: "work-one" },
	nextOwner: "kernel",
	nextAction: "brief",
	nextDueAt: now,
	now,
};

describe("kernel request persistence", () => {
	it("uses an indexed due-time range for tenant discovery on D1", async () => {
		let query = "";
		const sqlite = createMigratedSqlite();
		onTestFinished(() => sqlite.close());
		const db = createDbQueryClient(
			createD1Facade(sqlite, {
				onPrepare(sql) {
					query = sql;
				},
			}),
		);
		await listDueKernelRequestOrganizations(db, now);
		const plan = sqlite
			.prepare(`EXPLAIN QUERY PLAN ${query}`)
			.all(now, 5)
			.map((row) => String(row.detail))
			.join(" | ");
		expect(plan).toMatch(
			/SEARCH kernel_requests USING (?:COVERING )?INDEX \S+ \(next_due_at<\?\)/,
		);
	});
	it("uses an indexed due-time range for tenant discovery on Postgres", async () => {
		const queries: Array<{ sql: string; params: unknown[] }> = [];
		const { db, engine } = await fixture((sql, params) =>
			queries.push({ sql, params }),
		);
		await receiveKernelRequest(db, intake);
		await receiveKernelRequest(db, {
			...intake,
			id: "foreign",
			organizationId: "org-other",
			lastEventId: "received-foreign",
			nextDueAt: later,
		});
		await engine.exec(`
			INSERT INTO kernel_requests (id,organization_id,owner_user_id,source_kind,source_id,snapshot,next_owner,next_action,next_due_at,last_event_id,created_at,updated_at)
			SELECT 'future-' || n,'org-other','user-ada','home','future-' || n,snapshot,next_owner,next_action,'${later}','fixture-' || n,'${now}','${now}'
			FROM kernel_requests CROSS JOIN generate_series(1,5000) AS n WHERE id='foreign';
			ANALYZE kernel_requests;
		`);
		queries.length = 0;
		expect(await listDueKernelRequestOrganizations(db, now)).toEqual([
			{ organizationId: scope.organizationId },
		]);
		expect(queries).toHaveLength(1);
		const { sql, params } = queries[0]!;
		const { rows } = await engine.query<{ "QUERY PLAN": string }>(
			`EXPLAIN ${sql}`,
			params,
		);
		const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
		expect(plan).toMatch(
			/Index (Only )?Scan using kernel_requests_global_due_idx/,
		);
		expect(plan).toMatch(/Index Cond: .*next_due_at <=/);
		expect(plan).not.toContain("Seq Scan on kernel_requests");
	});
	it("skips stale writers without dropping a valid transition in the same batch", async () => {
		const { db } = await fixture();
		await receiveKernelRequest(db, intake);
		await transitionKernelRequest(db, transition);
		expect(
			await transitionKernelRequest(db, { ...transition, eventId: "loser" }),
		).toBeUndefined();
		const second = {
			...intake,
			id: "request-two",
			sourceId: "run-two",
			lastEventId: "received-two",
		};
		await receiveKernelRequest(db, second);
		await transitionKernelRequests(db, [
			{ ...transition, eventId: "stale-batch-writer" },
			{ ...transition, id: second.id, eventId: "filed-two" },
		]);
		expect((await listKernelRequestEvents(db, scope)).map((e) => e.id)).toEqual(
			["received-one", "filed-one"],
		);
		expect(
			(await listKernelRequestEvents(db, second)).map((e) => e.id),
		).toEqual(["received-two", "filed-two"]);
	});
	it("merges Postgres history with SQLite logs and prefers the primary on overlap", async () => {
		const { db } = await fixture();
		await receiveKernelRequest(db, intake);
		await transitionKernelRequest(db, transition);

		using logs = new DatabaseSync(":memory:");
		logs.exec(renderLogsDbSchema("kernel_request_events"));
		const add = logs.prepare(`INSERT INTO kernel_request_events
			(id, organization_id, owner_user_id, request_id, version, snapshot, created_at)
			VALUES (?, ?, ?, ?, ?, ?, ?)`);
		const older = JSON.stringify(snapshot);
		add.run(
			"archived",
			scope.organizationId,
			scope.ownerUserId,
			scope.id,
			0,
			older,
			now,
		);
		add.run(
			"filed-one",
			scope.organizationId,
			scope.ownerUserId,
			scope.id,
			2,
			older,
			now,
		);
		add.run(
			"other-owner",
			scope.organizationId,
			"other-owner",
			scope.id,
			3,
			older,
			now,
		);
		configureLogStore(
			db,
			{ LOGS_DB: createD1Facade(logs) },
			[],
			postgresClientView(db),
		);

		expect(
			(await listKernelRequestEvents(db, scope)).map(({ id, snapshot }) => [
				id,
				snapshot.state,
			]),
		).toEqual([
			["archived", "received"],
			["received-one", "received"],
			["filed-one", "filed"],
		]);
	});
	it("keeps the due page scoped and joins only eligible Home runs and Attempts", async () => {
		const { db, engine } = await fixture();
		await db.insert(coreTable(db, kernelRequests)).values([
			intake,
			{ ...intake, id: "matching", sourceId: "matching-run" },
			{
				...intake,
				id: "local",
				sourceKind: "agent_session_request",
				sourceId: "matching-run",
			},
			{ ...intake, id: "future", sourceId: "future-run", nextDueAt: later },
			{ ...intake, id: "closed", sourceId: "closed-run", nextDueAt: null },
			{ ...intake, id: "foreign", organizationId: "org-other" },
		]);
		const homeRun = {
			id: "matching-run",
			organizationId: scope.organizationId,
			conversationId: "conversation-one",
			status: "running" as const,
			metadata: { workItemId: "work-one" },
			createdAt: now,
			updatedAt: now,
		};
		await db
			.insert(coreTable(db, kernelRuntimeRuns))
			.values([
				homeRun,
				{ ...homeRun, id: intake.sourceId, organizationId: "org-other" },
			]);
		await db.insert(coreTable(db, workItems)).values({
			id: "work-one",
			orgId: scope.organizationId,
			title: "Example work",
			disposition: "accepted",
			admissionSpecRevision: "test",
			createdAt: now,
		});
		for (const [number, id] of ["attempt-a", "attempt-z"].entries()) {
			const admissionId = `${id}-admission`;
			await engine.query(
				`
				INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
				VALUES ($1,$2,'work-one',1,'test','tedi','example','admitted',$3,$4,$3)
			`,
				[admissionId, scope.organizationId, now, later],
			);
			await db.insert(coreTable(db, workAttempts)).values({
				id,
				admissionId,
				orgId: scope.organizationId,
				workItemId: "work-one",
				executorType: "tedi",
				executorId: "example",
				attemptNumber: number + 1,
				startedAt: now,
				heartbeatAt: now,
				finishedAt: now,
				expiresAt: later,
				runtimeState: "finished",
				outcome: "succeeded",
			});
		}
		const params = { organizationId: scope.organizationId, now };
		const absent = { homeRun: null, work: null, attempt: null };
		expect(
			await listDueKernelRequestsWithHomeRuns(db, { ...params, limit: 50 }),
		).toMatchObject([
			{ request: { id: "local" }, ...absent },
			{
				request: { id: "matching" },
				homeRun: { id: "matching-run" },
				work: { id: "work-one" },
				attempt: { id: "attempt-z", outcome: "succeeded" },
			},
			{ request: { id: scope.id }, ...absent },
		]);
		const page = await listDueKernelRequestsWithHomeRuns(db, {
			...params,
			limit: 2,
		});
		expect(page.map(({ request }) => request.id)).toEqual([
			"local",
			"matching",
		]);
	});
	it("rejects nonterminal intake without an owner, action, or valid due time", async () => {
		const { db } = await fixture();
		for (const patch of [
			{ nextOwner: "" },
			{ nextAction: "" },
			{ nextDueAt: null },
			{ nextDueAt: "invalid" },
		])
			await expect(
				receiveKernelRequest(db, { ...intake, ...patch }),
			).rejects.toThrow();
	});
	it("rolls back the state when appending the event fails", async () => {
		const { db, engine } = await fixture();
		await receiveKernelRequest(db, intake);
		await engine.exec(`
			CREATE FUNCTION reject_request_event() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				RAISE EXCEPTION 'simulated crash';
			END;
			$$;
			CREATE TRIGGER reject_event BEFORE INSERT ON kernel_request_events
			FOR EACH ROW EXECUTE FUNCTION reject_request_event();
		`);
		await expect(transitionKernelRequest(db, transition)).rejects.toThrow(
			"simulated crash",
		);
		expect(await getKernelRequest(db, scope)).toMatchObject({
			version: 1,
			snapshot: { state: "received" },
		});
		expect(
			(await listKernelRequestEvents(db, scope)).map((event) => event.id),
		).toEqual(["received-one"]);
	});
});
