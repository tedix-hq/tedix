import { learningInteractionEvents } from "@tedix/db/schema-pg/tables/evaluations";
import { describe, expect, it, vi } from "vite-plus/test";
import { listContinuityScopes } from "@tedix/db/queries/work-items/continuity-history";
import { getStallReceipt } from "@tedix/db/queries/work-items/stall-receipts";
import { readContinuity } from "../lib/stall-attention";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import {
	assessContinuity,
	assessContinuityPage,
	recoverStall,
	dispatchStallRecovery,
} from "./stall-recovery";

const createdAt = "2026-10-14T12:00:00.000Z";
const now = "2026-10-17T12:00:00.000Z";
async function fixture({ configured = true } = {}) {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "fictional-orchard", "fictional-forest");
	await engine.exec(`INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('river','fictional-orchard','River','river','active'),('moss','fictional-forest','Moss','moss','active');
 INSERT INTO organization_members(id,organization_id,user_id,email,role) VALUES ('ada','fictional-orchard','ada','ada@example.test','member');
 INSERT INTO projects(id,org_id,key,name,lead_tedi_id,created_at) VALUES ('orchard','fictional-orchard','ORCHARD','Orchard growth','river','${createdAt}'),('forest','fictional-forest','FOREST','Forest growth','moss','${createdAt}');`);
	if (configured)
		await engine.exec(
			`UPDATE projects SET metadata='{"continuity":{"idleHours":24}}'`,
		);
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
	return { engine, db, scope, send, recover };
}

describe("autonomous stall recovery", () => {
	it("keeps batched cadence assessments aligned with their scopes and windows", async () => {
		const { db, engine, scope } = await fixture();
		await engine.exec(`
			INSERT INTO work_items(id,org_id,title,project_id,created_at,disposition,admission_spec_revision,completed_at)
			VALUES ('at-start','fictional-orchard','Start','orchard','${createdAt}','completed','test','2026-10-16T12:00:00.000Z'),
				('at-end','fictional-orchard','End','orchard','${createdAt}','completed','test','${now}'),
				('foreign','fictional-forest','Foreign','forest','${createdAt}','completed','test','2026-10-16T12:00:00.000Z');
		`);
		const project = await scope();
		const policy = JSON.stringify({
			cadence: { everyHours: 24, minResults: 1, description: "Daily result" },
		});
		const scopes = [
			{ ...project, policy },
			project,
			{
				...project,
				kind: "objective" as const,
				key: "objective:orchard",
				policy,
			},
		];
		const results = await assessContinuityPage(
			db,
			scopes,
			Date.parse(now),
			"production",
		);
		expect(results.map((result) => result.promise?.delivered ?? null)).toEqual([
			1,
			null,
			0,
		]);
		expect(results).toEqual(
			await Promise.all(
				scopes.map((entry) => assessContinuity(db, entry, Date.parse(now))),
			),
		);
		await engine.query("UPDATE projects SET metadata=$1 WHERE id='orchard'", [
			JSON.stringify({ continuity: JSON.parse(policy) }),
		]);
		const attention = await readContinuity(
			db,
			project.orgId,
			new Date(now),
			"",
			"ada",
		);
		expect(attention.promises).toMatchObject([
			{ scopeId: project.id, status: "kept", delivered: 1 },
		]);
		expect(attention.stalls).toEqual([]);
	});

	it("dispatches an empty scope's explicit missed schedule without waking another tenant", async () => {
		const { engine, db } = await fixture({ configured: false });
		await engine.query("UPDATE projects SET metadata=$1 WHERE id='orchard'", [
			JSON.stringify({
				continuity: {
					cadence: {
						everyHours: 24,
						minResults: 1,
						description: "One result daily",
					},
				},
			}),
		]);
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
		const { engine, scope } = await fixture();
		// Seed settled Attempt history directly instead of replaying admissions.
		await engine.exec(`
		 ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard;
		 INSERT INTO work_items(id,org_id,title,project_id,created_at,disposition,admission_spec_revision)
		 VALUES ('next','fictional-orchard','Next','orchard','${createdAt}','accepted','test'),
		 ('done','fictional-orchard','Done','orchard','${createdAt}','completed','test');
		 INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,finished_at,runtime_state,outcome)
		 VALUES ('first','fictional-orchard','next','tedi','river',1,'${createdAt}','${createdAt}','2026-10-16T15:00:00.000Z','failed','failed'),
		 ('second','fictional-orchard','next','tedi','river',2,'${createdAt}','${createdAt}','2026-10-17T11:00:00.000Z','finished','succeeded'),
		 ('completed-failure','fictional-orchard','done','tedi','river',1,'${createdAt}','${createdAt}','2026-10-16T16:00:00.000Z','failed','failed');
		 ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_insert_guard;
		`);
		// Exercise the read-side tenant fence even for a corrupt historical row.
		await engine.exec(`
			SET LOCAL session_replication_role = replica;
			INSERT INTO work_attempts(id,org_id,work_item_id,executor_type,executor_id,attempt_number,started_at,heartbeat_at,finished_at,runtime_state,outcome)
			VALUES ('foreign','fictional-forest','next','tedi','moss',1,'${createdAt}','${now}','${now}','failed','failed');
		`);
		expect(await scope()).toMatchObject({
			pendingCount: 1,
			failedCount: 1,
			lastActivityAt: "2026-10-17T11:00:00.000Z",
		});
	});
	it("stops reporting a stall when the person excludes all remaining Work", async () => {
		const { db, engine, scope, send, recover } = await fixture();
		await engine.exec(`
			INSERT INTO work_items(id,org_id,title,project_id,created_at,disposition,admission_spec_revision,dispatch_state,metadata)
			VALUES ('drop','fictional-orchard','Intro','orchard','${createdAt}','accepted','test','ready','{}'),
			('refusal','fictional-orchard','Examples','orchard','${createdAt}','accepted','test','ready',
				'{"runBlock":{"version":1,"interactionId":"request","kind":"capability"}}');
		`);
		expect(await recover()).toBe(true);
		await engine.exec(`
			INSERT INTO work_item_comments(id,org_id,work_item_id,author_type,author_id,body,created_at,metadata)
			VALUES ('request:refused','fictional-orchard','refusal','system',NULL,'Work stays on hold','${now}','{}'),
			('decision-answer:request:answer','fictional-orchard','drop','user','ada',
				'Decision recorded for “Already followed up?” — answered: My decision: Drop the introduction follow-up; it is stale.',
				'${now}','{"schema":"tedix.decision-answer.v1","decision":"answered"}');
		`);
		expect(await scope()).toMatchObject({ pendingCount: 0, parkedCount: 2 });
		expect(await recover()).toBe(false);
		expect(send).toHaveBeenCalledTimes(1);
		const attention = await readContinuity(
			db,
			"fictional-orchard",
			new Date(now),
			"",
			"ada",
		);
		expect(attention.stalls).toEqual([]);
	});

	it("resumes once per incident", async () => {
		const { db, engine, send, recover } = await fixture();
		await engine.exec(`
			INSERT INTO work_items(id,org_id,title,project_id,created_at,disposition,admission_spec_revision)
			VALUES ('open','fictional-orchard','Open','orchard','${createdAt}','accepted','test');
		`);
		const attention = () =>
			readContinuity(
				db,
				"fictional-orchard",
				new Date(now),
				"",
				"ada",
				"production",
				60_000,
			);
		expect((await attention()).stalls).toEqual([]);
		expect(await recover()).toBe(true);
		expect((await attention()).stalls).toMatchObject([
			{
				scopeId: "orchard",
				cause: "open work has not advanced",
				reason: "tedi resume requested",
			},
		]);
		expect(await recover()).toBe(false);
		expect(send).toHaveBeenCalledTimes(1);
	});
	it("retries failed acceptance with the same incident key and never records a false receipt", async () => {
		const { db, scope } = await fixture();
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
		const { engine, db, recover, send } = await fixture();
		await engine.exec(
			"UPDATE projects SET lead_tedi_id='moss' WHERE id='orchard'",
		);
		expect(await recover()).toBe(false);
		expect(send).not.toHaveBeenCalled();
		const { rows } = await engine.query(
			"SELECT metadata->>'cause' AS cause FROM learning_interaction_events WHERE organization_id='fictional-orchard'",
		);
		expect(rows).toEqual([{ cause: "no owner" }]);
		await engine.exec("UPDATE projects SET status='paused' WHERE id='orchard'");
		expect(await listContinuityScopes(db, "", "fictional-orchard")).toEqual([]);
	});
	it("continues other tenants after a failed acceptance, and retries only the failed wake", async () => {
		const { db } = await fixture();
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
