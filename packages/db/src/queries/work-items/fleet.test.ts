import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { createD1Facade } from "../../test/d1-facade";
import { createMigratedSqlite } from "../../test/migrated-sqlite";
import { getWorkFleetProjection } from "./fleet";

function fixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	// The projection reads leases as stored; how they were admitted is not under test.
	sqlite.exec(
		"DROP TRIGGER work_attempt_admission_insert_guard; DROP TRIGGER work_resource_reservation_insert_guard",
	);
	return sqlite;
}
const ITEM_COLUMNS =
	"id,org_id,disposition,title,created_at,admission_spec_revision";
const ATTEMPT_COLUMNS =
	"id,org_id,work_item_id,runtime_state,expires_at,executor_type,executor_id,attempt_number,started_at,heartbeat_at";
const item = (id: string, disposition: string) =>
	`('${id}','org-a','${disposition}','Fleet','2026-08-20T00:00:00.000Z','revision-1')`;
const attempt = (
	id: string,
	workItemId: string,
	state: string,
	expiresAt: string,
) =>
	`('${id}','org-a','${workItemId}','${state}','${expiresAt}','tedi','tedi',1,'2026-08-21T00:00:00.000Z','2026-08-21T00:00:00.000Z')`;

describe("Work fleet projection", () => {
	it("executes all aggregate reads as one D1-safe batch", async () => {
		const sqlite = fixture();
		sqlite.exec(`
			INSERT INTO work_items (${ITEM_COLUMNS}) VALUES ${item("item", "accepted")};
			INSERT INTO work_attempts (${ATTEMPT_COLUMNS})
			VALUES ${attempt("attempt", "item", "running", "2026-08-21T05:00:00.000Z")};
			INSERT INTO work_resource_pools (id,org_id,resource_key,allocation_mode,capacity,enabled,created_at)
			VALUES ('pool','org-a','browser','capacity',2,1,'2026-08-20T00:00:00.000Z');
			INSERT INTO work_resource_reservations
			(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at)
			VALUES ('reservation','org-a','admission','item','pool',1,'browser',1,'active','2026-08-21T00:00:00.000Z','2026-08-21T05:00:00.000Z');
		`);

		const projection = await getWorkFleetProjection(
			createDbQueryClient(createD1Facade(sqlite)),
			{ orgId: "org-a", now: "2026-08-21T04:00:00.000Z" },
		);

		expect(projection).toMatchObject({
			workItems: { total: 1, byDisposition: { accepted: 1 } },
			attempts: { total: 1, active: 1 },
			resources: {
				poolCount: 1,
				totalCapacity: 2,
			},
		});
		expect(projection.attention.actions).toEqual([]);
	});

	it("ranks only actionable pressure and does not double-count overdue interactions", async () => {
		const sqlite = fixture();
		sqlite.exec(`
			INSERT INTO work_items (${ITEM_COLUMNS}) VALUES ${item("item", "accepted")};
			INSERT INTO work_attempts (${ATTEMPT_COLUMNS})
			VALUES ${attempt("stale", "item", "running", "2026-08-21T03:00:00.000Z")};
			INSERT INTO work_interactions (id,org_id,work_item_id,status,due_at,kind,subject,prompt,creator_type,creator_id,created_at) VALUES
			('overdue','org-a','item','open','2026-08-21T03:00:00.000Z','question','Fleet','Ready?','system','tedix','2026-08-20T00:00:00.000Z'),
			('open','org-a','item','open','2026-08-21T05:00:00.000Z','question','Fleet','Ready?','system','tedix','2026-08-20T00:00:00.000Z');
			INSERT INTO organization_members (id,organization_id,descope_user_id,user_id,email,role,status)
			VALUES ('member','org-a','owner','owner','owner@example.test','owner','active');
			INSERT INTO work_approval_proposals (id,org_id,status,expires_at,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,rationale,created_at)
			VALUES ('approval','org-a','pending','2026-08-21T05:00:00.000Z','item',1,'deploy','deploy','{}','system','tedix','user','owner','Ship it','2026-08-20T00:00:00.000Z');
		`);

		const projection = await getWorkFleetProjection(
			createDbQueryClient(createD1Facade(sqlite)),
			{ orgId: "org-a", now: "2026-08-21T04:00:00.000Z" },
		);

		expect(
			projection.attention.actions.map(({ key, count }) => ({ key, count })),
		).toEqual([
			{ key: "stale_attempt_leases", count: 1 },
			{ key: "overdue_interactions", count: 1 },
			{ key: "approval_backlog", count: 1 },
			{ key: "interaction_backlog", count: 1 },
		]);
		expect(projection.attention.actions[0]?.href).toBe("/work?tab=in-progress");
	});

	it("counts stale leases on terminal Work Items as census but not as attention", async () => {
		const sqlite = fixture();
		sqlite.exec(`
			INSERT INTO work_items (${ITEM_COLUMNS}) VALUES
			${item("accepted", "accepted")},
			${item("completed", "completed")},
			${item("cancelled", "cancelled")};
			INSERT INTO work_attempts (${ATTEMPT_COLUMNS}) VALUES
			${attempt("stale-accepted", "accepted", "running", "2026-08-21T03:00:00.000Z")},
			${attempt("stale-completed", "completed", "running", "2026-08-21T03:00:00.000Z")},
			${attempt("stale-cancelled", "cancelled", "waiting", "2026-08-21T03:00:00.000Z")};
		`);

		const projection = await getWorkFleetProjection(
			createDbQueryClient(createD1Facade(sqlite)),
			{ orgId: "org-a", now: "2026-08-21T04:00:00.000Z" },
		);

		expect(projection.attempts.staleLeases).toBe(3);
		expect(projection.attention.staleAttemptLeases).toBe(1);
		expect(
			projection.attention.actions.map(({ key, count }) => ({ key, count })),
		).toEqual([{ key: "stale_attempt_leases", count: 1 }]);
	});
});
