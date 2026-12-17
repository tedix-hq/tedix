import { fileURLToPath } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbQueryClient, type DbQueryClient } from "../query-client";
import { listDailyCreditUsage } from "../queries/billing/dashboard";
import { getReplyDraftLeaderboard } from "../queries/work-items/reply-draft-outcomes";
import { listReadyWork } from "../queries/work-items/scheduler";
import { workItemComments } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { coreTable } from "./client";
import { jsonParameter, jsonRead } from "./dialect";

const at = "2026-08-20T00:00:00.000Z";
const later = "2026-09-01T00:00:00.000Z";

for (const store of ["d1", "pglite"] as const) {
	describe(store, () => {
		let db: DbQueryClient;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				db = createDbQueryClient(createD1Facade(sqlite));
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../drizzle-pg", import.meta.url),
					),
				})) {
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				}
			}
			await db.run(
				sql`INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other')`,
			);
			await db.run(
				sql`INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('drafter','org','Drafter','drafter','active')`,
			);
			await db.run(
				sql`INSERT INTO users(id,email) VALUES ('user','user@example.com')`,
			);
			await db.run(
				sql`INSERT INTO organization_members(id,organization_id,descope_user_id,user_id,email,status) VALUES ('member','org','user','user','user@example.com','active')`,
			);
			await db.run(sql`INSERT INTO work_items(id,org_id,title,disposition,risk_level,work_class,purpose_exception_expires_at,admission_spec_revision,created_at)
				VALUES ('work','org','Work','accepted','low','hygiene',${later},'revision-1',${at})`);
		}, 60000);
		afterAll(async () => {
			await close();
		});

		it("returns exact safe-integer daily credit totals as numbers", async () => {
			for (const [id, org, credits] of [
				["a", "org", Number.MAX_SAFE_INTEGER - 1],
				["b", "org", 1],
				["c", "other", 99],
			] as const) {
				await db.run(sql`INSERT INTO billing_credit_consumptions(id,organization_id,kind,source_ref,period_start,period_end,credits,included_credits,top_up_credits,payg_credits,payg_charge_micros,created_at)
					VALUES (${id},${org},'ai',${id},${at},${later},${credits},${credits},0,0,0,${at})`);
			}
			expect(
				await listDailyCreditUsage(db, {
					organizationId: "org",
					from: at,
					to: later,
				}),
			).toEqual([
				{ day: "2026-08-20", kind: "ai", credits: Number.MAX_SAFE_INTEGER },
			]);
			await db.run(sql`INSERT INTO billing_credit_consumptions(id,organization_id,kind,source_ref,period_start,period_end,credits,included_credits,top_up_credits,payg_credits,payg_charge_micros,created_at)
				VALUES ('overflow','org','ai','overflow',${at},${later},2,2,0,0,0,${at})`);
			await expect(
				listDailyCreditUsage(db, {
					organizationId: "org",
					from: at,
					to: later,
				}),
			).rejects.toMatchObject(
				store === "d1"
					? {
							cause: {
								code: "ERR_OUT_OF_RANGE",
								message:
									"Value is too large to be represented as a JavaScript number: 9007199254740993",
							},
						}
					: { message: "Daily credit usage exceeds safe monetary precision" },
			);
		});

		it("decodes selected JSON numbers and preserves nulls and SQL decimal arithmetic", async () => {
			const comments = coreTable(db, workItemComments);
			await db.insert(comments).values({
				id: "numbers",
				orgId: "org",
				workItemId: "work",
				authorType: "system",
				body: "Numbers",
				createdAt: at,
				metadata: {
					fraction: 0.125,
					integer: Number.MAX_SAFE_INTEGER,
					a: 0.1,
					b: 0.2,
					nil: null,
				},
			});
			const number = (key: string) =>
				jsonRead(db, comments.metadata, [key], "number");
			const select = () =>
				db
					.select({
						fraction: number("fraction"),
						integer: number("integer"),
						nil: number("nil"),
						missing: number("missing"),
					})
					.from(comments)
					.where(eq(comments.id, "numbers"));
			const expected = [
				{
					fraction: 0.125,
					integer: Number.MAX_SAFE_INTEGER,
					nil: null,
					missing: null,
				},
			];
			expect(await select()).toEqual(expected);
			expect(await db.batch([select()])).toEqual([expected]);
			if (store === "pglite") {
				const [row] = await db
					.select({
						exact: sql`(${number("a")} + ${number("b")}) = 0.3`,
						raw: sql`0.12345678901234567890123456789::numeric`,
					})
					.from(comments)
					.where(eq(comments.id, "numbers"));
				expect(row).toEqual({
					exact: true,
					raw: "0.12345678901234567890123456789",
				});
			}
		});

		it("keeps nullable reply averages null and returns populated averages as numbers", async () => {
			const quiet = {
				schema: "tedix.decision-capture.v1",
				triage: { status: "ok", urgency: "later", urgentLabels: [] },
			};
			await db.run(sql`INSERT INTO work_interactions(id,org_id,work_item_id,kind,subject,prompt,creator_type,creator_id,target_type,target_id,created_at,metadata)
				VALUES ('question','org','work','question','Question','Answer?','system','tedix','user','user',${at},${jsonParameter(db, quiet)})`);
			await db.run(sql`INSERT INTO work_interaction_reply_drafts(id,org_id,interaction_id,drafter_type,drafter_id,body,rationale,created_at)
				VALUES ('draft','org','question','tedi','drafter','Answer','A reply','2026-08-20T00:00:31.000Z')`);
			const [row] = await getReplyDraftLeaderboard(db, {
				orgId: "org",
				targetUserId: "user",
				since: at,
				todaySince: "2026-08-21T00:00:00.000Z",
			});
			expect(row).toMatchObject({
				week: { answered: 1, avgReplySeconds: 31 },
				today: { answered: 0, avgReplySeconds: null },
			});
		});

		it("adds reserved resource quantities numerically when scheduling", async () => {
			await db.run(
				sql`INSERT INTO work_resource_pools(id,org_id,resource_key,allocation_mode,capacity,created_at) VALUES ('pool','org','browser','capacity',5,${at})`,
			);
			await db.run(
				sql`INSERT INTO work_resource_requirements(org_id,work_item_id,resource_key,quantity,created_at,updated_at) VALUES ('org','work','browser',2,${at},${at})`,
			);
			await db.run(
				sql`INSERT INTO work_admissions(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at) VALUES ('admission','org','work',1,'revision-1','tedi','drafter','admitted',${at},${later},${at})`,
			);
			await db.run(
				sql`INSERT INTO work_resource_reservations(id,org_id,admission_id,work_item_id,pool_id,pool_version,resource_key,quantity,state,reserved_at,expires_at) VALUES ('reservation','org','admission','work','pool',1,'browser',2,'active',${at},${later})`,
			);
			const result = await listReadyWork(db, {
				orgId: "org",
				executorType: "tedi",
				executorId: "drafter",
				now: at,
			});
			expect(result.data).toHaveLength(1);
			expect(result.data[0]?.resourceClaims).toEqual([
				{
					poolId: "pool",
					resourceKey: "browser",
					allocationMode: "capacity",
					quantity: 2,
					capacity: 5,
					reserved: 2,
				},
			]);
		});
	});
}
