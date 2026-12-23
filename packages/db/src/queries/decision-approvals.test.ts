import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createD1Facade } from "../test/d1-facade";
import { listUnlabelledDecisionApprovals } from "./decision-label-sweep";
import { insertDecisionOutcomeLabel } from "./decision-learning";

it.each(["postgres", "d1"] as const)(
	"%s: looks up exposures by tenant, actor and card for each resolved approval",
	async (store) => {
		let query = "";
		const fixture = await (async () => {
			if (store === "postgres") {
				const { db, engine, close } = await createMigratedPostgres();
				onTestFinished(close);
				await engine.exec(`
				INSERT INTO organizations (id, name, slug) VALUES
					('org-lighthouse','Lighthouse','lighthouse'), ('org-harbor','Harbor','harbor');
				INSERT INTO tedis (id, organization_id, name, slug)
					VALUES ('tedi','org-lighthouse','Reviewer','reviewer');
			`);
				return {
					db,
					sqlite: null,
					prepare(statement: string) {
						let parameter = 0;
						const sql = statement.replaceAll("?", () => `$${++parameter}`);
						return (...params: unknown[]) => engine.query(sql, params);
					},
				};
			}
			const sqlite = createMigratedSqlite({ foreignKeys: false });
			onTestFinished(() => sqlite.close());
			return {
				db: createDbClient(
					createD1Facade(sqlite, {
						onPrepare: (sql) => {
							query = sql;
						},
					}),
				),
				sqlite,
				prepare(statement: string) {
					const prepared = sqlite.prepare(statement);
					return async (...params: (string | number | null)[]) =>
						prepared.run(...params);
				},
			};
		})();
		const { db, sqlite, prepare } = fixture;
		const now = "2026-10-21T12:00:00.000Z";
		const earlier = "2026-10-21T10:00:00.000Z";
		const expiry = "2026-11-21T12:00:00.000Z";
		const approval = prepare(`INSERT INTO tedi_approval_requests
 (id,tedi_id,org_id,action_type,description,payload,status,created_at,expires_at,resolved_at,resolved_by)
 VALUES (?, 'tedi', 'org-lighthouse','review','Review','{}',?, ?, ?, ?, 'river')`);
		const exposure = prepare(`INSERT INTO decision_exposures
 (id,organization_id,actor_id,card_id,session_id,class_id,snapshot,context,occurred_at,expires_at)
 VALUES (?, ?, ?, ?, 'session','review','{}','{}',?,?)`);
		// SQLite needs the larger population to reproduce the production plan.
		const limit = sqlite ? 50 : 2;
		const unrelatedReceipts = sqlite ? 300 : limit;
		for (let i = 0; i < unrelatedReceipts; i++) {
			await approval(`noise-${i}`, "approved", earlier, expiry, now);
			await exposure(
				`noise-${i}`,
				"org-lighthouse",
				"river",
				`other:${i}`,
				earlier,
				expiry,
			);
		}
		await approval("target", "approved", earlier, expiry, now);
		await approval("pending", "pending", earlier, expiry, now);
		await exposure(
			"match",
			"org-lighthouse",
			"river",
			"approval:target",
			earlier,
			expiry,
		);
		await exposure(
			"match-again",
			"org-lighthouse",
			"river",
			"approval:target",
			earlier,
			expiry,
		);
		await exposure(
			"other-tenant",
			"org-harbor",
			"river",
			"approval:target",
			earlier,
			expiry,
		);
		await exposure(
			"other-actor",
			"org-lighthouse",
			"lake",
			"approval:target",
			earlier,
			expiry,
		);
		await exposure(
			"future",
			"org-lighthouse",
			"river",
			"approval:target",
			expiry,
			expiry,
		);
		await exposure(
			"expired",
			"org-lighthouse",
			"river",
			"approval:target",
			earlier,
			earlier,
		);
		await exposure(
			"pending",
			"org-lighthouse",
			"river",
			"approval:pending",
			earlier,
			expiry,
		);
		// Reproduce the cardinality estimates that selected the production nested scan.
		sqlite?.exec(`ANALYZE;
 UPDATE sqlite_stat1 SET stat='928 1' WHERE idx='idx_decision_exposure_expiry';
 UPDATE sqlite_stat1 SET stat='928 558 558 140' WHERE idx='idx_decision_exposure_org_actor_card';
 UPDATE sqlite_stat1 SET stat='1043 74 55' WHERE idx='idx_approval_requests_status';
 UPDATE sqlite_stat1 SET stat='1043 2' WHERE idx='idx_approval_requests_resolved';
 ANALYZE sqlite_schema;`);
		expect(
			(await listUnlabelledDecisionApprovals(db, now, limit))
				.map((r) => r.exposureId)
				.sort(),
		).toEqual(["match", "match-again"]);
		if (sqlite) {
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all("approved", "rejected", now, limit)
				.map((r) => String(r.detail))
				.join("\n");
			expect(plan).toMatch(
				/SEARCH .*idx_decision_exposure_org_actor_card \(organization_id=\? AND actor_id=\? AND card_id=\?\)/,
			);
			expect(plan).not.toContain("idx_decision_exposure_expiry");
		}
		// A lower time bound only leaves out approvals resolved before it.
		expect(
			(await listUnlabelledDecisionApprovals(db, now, 50, now))
				.map((r) => r.exposureId)
				.sort(),
		).toEqual(["match", "match-again"]);
		expect(await listUnlabelledDecisionApprovals(db, now, 50, expiry)).toEqual(
			[],
		);
		await insertDecisionOutcomeLabel(db, {
			id: "org-lighthouse:target:immediate",
			organizationId: "org-lighthouse",
			actorId: "river",
			cardId: "approval:target",
			classId: "review",
			window: "immediate",
			outcome: {
				label: "unchanged_approval",
				evidenceSource: "canonical_receipt",
				reason: null,
				exposureId: "match",
				receiptId: "target",
				decidedAt: now,
				laterToDecisionMs: null,
			},
			observedAt: now,
			dueAt: now,
			expiresAt: expiry,
		});
		expect(await listUnlabelledDecisionApprovals(db, now)).toEqual([]);
	},
);
