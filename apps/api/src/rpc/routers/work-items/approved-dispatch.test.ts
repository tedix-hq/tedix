import { call } from "@orpc/server";
import { expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { deriveWorkItemReadiness } from "@tedix/db/queries/work-items/readiness";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import type { BaseContext } from "../../orpc";

vi.mock("./policy-helpers", async (original) => ({
	...(await original<typeof import("./policy-helpers")>()),
	workItemStewardActor: vi.fn(async () => ({
		type: "user",
		id: "fictional-owner",
	})),
}));
import { getReadinessProcedure } from "./work-item-readiness";
import { updateSpecificationProcedure } from "./work-item-update-specification";

const ITEM = "11111111-1111-4111-8111-111111111111";
const ORG = "org-fictional";

it.each([
	{ laneDispatch: { state: "ready" as const } },
	{ executorReference: { type: "external_agent" as const, id: "codex" } },
	{ executorReference: { type: "external_agent" as const, id: "claude-code" } },
])(
	"re-queues approved high-risk Work with immutable approval guards: %j",
	async (change) => {
		const sqlite = createMigratedSqlite();
		try {
			sqlite.exec(`
				INSERT INTO organizations(id,name,slug) VALUES('${ORG}','Fictional organization','fictional');
				INSERT INTO users(id,email) VALUES('fictional-owner','owner@example.test');
				INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status)
				VALUES('owner-membership','${ORG}','fictional-owner','fictional-owner','owner@example.test','owner','active');
			`);
			sqlite
				.prepare(
					"INSERT INTO work_items(id,org_id,title,disposition,risk_level,work_class,purpose_exception_expires_at,admission_spec_revision,created_at,metadata,executor_type,executor_id,dispatch_state) VALUES(?,?,?,'accepted','high','maintenance','2099-01-01T00:00:00.000Z','reviewed','2026-10-20T00:00:00.000Z',?,'external_agent','codex','held')",
				)
				.run(ITEM, ORG, "Fictional change", JSON.stringify({}));
			sqlite
				.prepare(
					"INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at) VALUES('proposal',?,?,1,'risk:high','admission','{}','system','tedix','user','fictional-owner','pending','Reviewed scope','2099-01-01T00:00:00.000Z','2026-10-20T00:00:00.000Z')",
				)
				.run(ORG, ITEM);
			sqlite.exec(
				"INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at) VALUES('decision','proposal',2,'approved','user','fictional-owner','Reviewed scope','2026-10-20T00:00:00.000Z')",
			);
			const db = createDbClient(createD1Facade(sqlite));
			const readiness = () =>
				deriveWorkItemReadiness(db, {
					orgId: ORG,
					workItemId: ITEM,
					budgetAdmissible: true,
					resourcesAvailable: true,
				});
			expect(await readiness()).toMatchObject({
				state: "evaluation_required",
				ready: false,
				reasons: [
					{
						code: "evaluation_required",
						detail: expect.stringContaining("dispatch plan holds"),
					},
				],
				gates: expect.arrayContaining([
					{
						gate: "risk",
						evaluation: "passed",
						detail: "Risk high was approved",
					},
				]),
			});
			const update = () =>
				updateSpecificationProcedure["~orpc"].handler!({
					input: { id: ITEM, expectedWorkItemVersion: 1, ...change },
					context: { db, organizationId: ORG } as BaseContext,
					path: ["workItems", "updateSpecification"],
					procedure: updateSpecificationProcedure,
					signal: undefined,
					lastEventId: undefined,
				});
			const updated = await update();
			expect(updated.version).toBe(2);
			expect(updated.disposition).toBe("accepted");
			expect(updated.dispatchState).toBe("ready");
			expect(updated.executorId).toBe(
				"executorReference" in change ? change.executorReference.id : "codex",
			);
			expect(
				sqlite
					.prepare(
						"SELECT work_item_version AS version, status FROM work_approval_proposals",
					)
					.get(),
			).toEqual({ version: 1, status: "approved" });
			expect((await readiness()).state).toBe(
				"executorReference" in change &&
					change.executorReference.id === "claude-code"
					? "approval_blocked"
					: "ready",
			);
			expect(
				sqlite.prepare("SELECT id, body FROM work_item_comments").all(),
			).toEqual([
				{
					id: updated.metadata?.laneDispatchReceiptId,
					body: expect.stringContaining("Dispatched to "),
				},
			]);
			await expect(update()).rejects.toThrow("Work changed");
			expect((await getWorkItemById(db, ITEM, ORG))?.version).toBe(2);
			expect(
				sqlite.prepare("SELECT count(*) AS n FROM work_item_comments").get()?.n,
			).toBe(1);
		} finally {
			sqlite.close();
		}
	},
);

it("reads executor readiness with resource and budget checks in five D1 statements", async () => {
	const sqlite = createMigratedSqlite();
	try {
		sqlite.exec(`
   INSERT INTO organizations(id,name,slug) VALUES('orchard','Orchard','orchard');
   INSERT INTO users(id,email) VALUES('owner','owner@example.test');
   INSERT INTO organization_members(id,organization_id,user_id,descope_user_id,email,role,status) VALUES('owner','orchard','owner','owner','owner@example.test','owner','active');
   INSERT INTO tedis(id,organization_id,name,slug) VALUES('gardener','orchard','Gardener','gardener');
   INSERT INTO work_items(id,org_id,title,disposition,risk_level,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
   VALUES('${ITEM}','orchard','Harvest','accepted','high','maintenance','2099-01-01T00:00:00.000Z','harvest-v1','2026-01-01T00:00:00.000Z');
   INSERT INTO work_approval_proposals(id,org_id,work_item_id,work_item_version,authority_key,action,proposal,requester_type,requester_id,approver_type,approver_id,status,rationale,expires_at,created_at)
   VALUES('review','orchard','${ITEM}',1,'risk:high','admission','{}','system','tedix','user','owner','pending','Reviewed','2099-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
   INSERT INTO work_approval_decisions(id,proposal_id,resolved_proposal_version,decision,decider_type,decider_id,rationale,decided_at)
   VALUES('reviewed','review',2,'approved','user','owner','Reviewed','2026-01-01T00:00:00.000Z');
   INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES('tools','orchard','tools','capacity',2,'2026-01-01T00:00:00.000Z');
   INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES('orchard','${ITEM}','tools',1,'2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z');
   INSERT INTO work_budget_envelopes(id,org_id,scope_type,scope_id,limit_micros,reservation_micros,currency,created_at) VALUES('budget','orchard','work_item','${ITEM}',100,10,'USD','2026-01-01T00:00:00.000Z');
  `);
		const statements: string[] = [];
		const db = createDbClient(
			createD1Facade(sqlite, {
				maxBoundParams: 100,
				onPrepare: (query) => {
					statements.push(query);
				},
			}),
		);
		const result = await call(
			getReadinessProcedure,
			{ id: ITEM },
			{
				context: {
					db,
					env: {},
					headers: new Headers({
						"X-Service-Binding": "true",
						"X-Tedix-Org-Id": "orchard",
						"X-Tedix-Tedi-Id": "gardener",
						"X-Tedix-Tedi-Scopes": "mcp:messaging.write",
					}),
				} as BaseContext,
			},
		);
		expect(result).toMatchObject({ state: "ready", ready: true, reasons: [] });
		expect(result.gates.every((gate) => gate.evaluation === "passed")).toBe(
			true,
		);
		expect(statements).toHaveLength(5);
	} finally {
		sqlite.close();
	}
});
