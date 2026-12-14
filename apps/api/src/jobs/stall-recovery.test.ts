import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { learningInteractionEvents } from "@tedix/db/schema/learning-feedback";
import { listContinuityScopes } from "@tedix/db/queries/work-items/continuity-history";
import { getStallReceipt } from "@tedix/db/queries/work-items/stall-receipts";
import {
	assessContinuity,
	recoverStall,
	dispatchStallRecovery,
} from "./stall-recovery";

const createdAt = "2026-10-14T12:00:00.000Z";
const now = "2026-10-17T12:00:00.000Z";
function fixture({ configured = true } = {}) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('river','fictional-orchard','River','river','active'),('moss','fictional-forest','Moss','moss','active');
 INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role) VALUES ('ada','fictional-orchard','ada','ada','ada@example.test','member');
 INSERT INTO projects(id,org_id,key,name,lead_tedi_id,created_at) VALUES ('orchard','fictional-orchard','ORCHARD','Orchard growth','river','${createdAt}'),('forest','fictional-forest','FOREST','Forest growth','moss','${createdAt}');`);
	if (configured)
		sqlite.exec(
			`UPDATE projects SET metadata='{"continuity":{"idleHours":24}}'`,
		);
	const db = createDbClient(createD1Facade(sqlite));
	const scope = async () =>
		(await listContinuityScopes(db, "", "fictional-orchard"))[0]!;
	const send = vi.fn(async () =>
		Response.json({ accepted: true, run_id: "resume-run" }),
	);
	const recover = async () => {
		const s = await scope();
		return recoverStall(
			db,
			s,
			await assessContinuity(db, s, Date.parse(now)),
			now,
			send,
			{ ENVIRONMENT: "production" },
		);
	};
	return { sqlite, db, scope, send, recover };
}

describe("autonomous stall recovery", () => {
	it("dispatches an empty scope's explicit missed schedule without waking another tenant", async () => {
		const { sqlite, db } = fixture({ configured: false });
		sqlite.prepare("UPDATE projects SET metadata=? WHERE id='orchard'").run(
			JSON.stringify({
				continuity: {
					cadence: {
						everyHours: 24,
						minResults: 1,
						description: "One result daily",
					},
				},
			}),
		);
		const fetch = vi.fn(async (_request: Request) =>
			Response.json({ accepted: true, run_id: "scheduled-run" }),
		);
		const env = {
			ENVIRONMENT: "production",
			TEDI_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		expect(await dispatchStallRecovery(db, env, Date.parse(now))).toBe(1);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(fetch.mock.calls[0]![0].headers.get("X-Tedix-Host")).toBe(
			"river.tedi.tedix.dev",
		);
		expect(
			(await db.select().from(learningInteractionEvents)).every(
				(row) => row.organizationId === "fictional-orchard",
			),
		).toBe(true);
	});
	it("counts pending Work once across retries and excludes foreign attempts", async () => {
		const { sqlite, scope } = fixture();
		// Seed settled Attempt history directly instead of replaying admissions.
		sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
		sqlite.exec(`
		 INSERT INTO work_items(id,org_id,title,project_id,created_at,disposition,admission_spec_revision)
		 VALUES ('next','fictional-orchard','Next','orchard','${createdAt}','accepted','test'),
		 ('done','fictional-orchard','Done','orchard','${createdAt}','completed','test');
		 INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,finished_at,runtime_state,outcome)
		 VALUES ('first','fictional-orchard','next','tedi','river',1,'${createdAt}','${createdAt}','2026-10-16T15:00:00.000Z','failed','failed'),
		 ('second','fictional-orchard','next','tedi','river',2,'${createdAt}','${createdAt}','2026-10-17T11:00:00.000Z','finished','succeeded'),
		 ('completed-failure','fictional-orchard','done','tedi','river',1,'${createdAt}','${createdAt}','2026-10-16T16:00:00.000Z','failed','failed'),
		 ('foreign','fictional-forest','next','tedi','moss',1,'${createdAt}','${now}','${now}','failed','failed');
		`);
		expect(await scope()).toMatchObject({
			pendingCount: 1,
			failedCount: 1,
			lastActivityAt: "2026-10-17T11:00:00.000Z",
		});
	});
	it("resumes once per incident", async () => {
		const { send, recover } = fixture();
		expect(await recover()).toBe(true);
		expect(await recover()).toBe(false);
		expect(send).toHaveBeenCalledTimes(1);
	});
	it("retries failed acceptance with the same incident key and never records a false receipt", async () => {
		const { db, scope } = fixture();
		const s = await scope();
		const assessment = await assessContinuity(db, s, Date.parse(now));
		const send = vi.fn(
			async (_request: Request) =>
				new Response("temporarily unavailable", { status: 503 }),
		);
		await expect(
			recoverStall(db, s, assessment, now, send, { ENVIRONMENT: "production" }),
		).rejects.toThrow();
		expect(
			await getStallReceipt(db, s.orgId, `${assessment.incidentKey}:accepted`),
		).toBeNull();
		const first = await (send.mock.calls[0]![0] as Request).json();
		await expect(
			recoverStall(db, s, assessment, now, send, { ENVIRONMENT: "production" }),
		).rejects.toThrow();
		expect(await (send.mock.calls[1]![0] as Request).json()).toEqual(first);
	});
	it("records owner failures without cross-tenant dispatch and excludes paused projects", async () => {
		const { sqlite, db, recover, send } = fixture();
		sqlite.exec("UPDATE projects SET lead_tedi_id='moss' WHERE id='orchard'");
		expect(await recover()).toBe(false);
		expect(send).not.toHaveBeenCalled();
		const cause = sqlite
			.prepare(
				"SELECT metadata FROM learning_interaction_events WHERE organization_id='fictional-orchard'",
			)
			.get() as { metadata: string };
		expect(JSON.parse(cause.metadata).cause).toBe("no owner");
		sqlite.exec("UPDATE projects SET status='paused' WHERE id='orchard'");
		expect(await listContinuityScopes(db, "", "fictional-orchard")).toEqual([]);
	});
	it("continues other tenants after a failed acceptance, and retries only the failed wake", async () => {
		const { db } = fixture();
		let rejectForest = true;
		const fetch = vi.fn(async (request: Request) =>
			request.headers.get("X-Tedix-Host")?.startsWith("moss.") && rejectForest
				? new Response("unavailable", { status: 503 })
				: Response.json({ accepted: true, run_id: "accepted-run" }),
		);
		const env = {
			ENVIRONMENT: "production",
			TEDI_SERVICE: { fetch },
		} as unknown as CloudflareEnv;
		await expect(
			dispatchStallRecovery(db, env, Date.parse(now)),
		).rejects.toThrow("Stall recovery incomplete");
		expect(fetch).toHaveBeenCalledTimes(2);
		rejectForest = false;
		expect(await dispatchStallRecovery(db, env, Date.parse(now))).toBe(0);
		expect(
			await dispatchStallRecovery(db, env, Date.parse(now) + 120_000),
		).toBe(1);
		expect(fetch).toHaveBeenCalledTimes(3);
	});
});
