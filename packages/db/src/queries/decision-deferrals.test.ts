import { createMigratedPostgres } from "../test/test-postgres";
import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import {
	decisionExposures,
	decisionOutcomeLabels,
	learningInteractionEvents,
} from "../schema/learning-feedback";
import { schemaDdl } from "../test/schema-ddl";
import { createD1Facade } from "../test/d1-facade";
import {
	insertDecisionOutcomeLabel,
	listUnlabelledDecisionDeferrals,
} from "./decision-learning";

it.each(["postgres", "d1"] as const)(
	"%s: matches deferrals by tenant, recipient, time and unlabelled receipt without multiplying feedback scans",
	async (store) => {
		let query = "";
		const fixture = await (async () => {
			if (store === "postgres") {
				const { db, engine, close } = await createMigratedPostgres();
				onTestFinished(close);
				await engine.exec(`
				INSERT INTO organizations (id, name, slug) VALUES
					('org-lighthouse','Lighthouse','lighthouse'), ('org-harbor','Harbor','harbor');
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
			const sqlite = new DatabaseSync(":memory:");
			sqlite.exec(
				schemaDdl(
					decisionExposures,
					decisionOutcomeLabels,
					learningInteractionEvents,
				),
			);
			sqlite.exec("PRAGMA foreign_keys = OFF");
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
		const now = "2026-10-20T12:00:00.000Z";
		const earlier = "2026-10-20T10:00:00.000Z";
		const expiry = "2026-11-20T12:00:00.000Z";
		const exposure = prepare(`INSERT INTO decision_exposures
		(id, organization_id, actor_id, card_id, session_id, class_id, snapshot, context, occurred_at, expires_at)
		VALUES (?, ?, ?, ?, 'session', 'review', '{}', '{}', ?, ?)`);
		const event = prepare(`INSERT INTO learning_interaction_events
		(id, organization_id, actor_type, actor_id, client_event_id, event_kind, scope_kind, scope_id, surface, target_id, metadata, occurred_at, created_at)
		VALUES (?, ?, 'user', ?, ?, 'rejected', ?, ?, ?, ?,
			${sqlite ? "json_object('decisionChoice', ?)" : "jsonb_build_object('decisionChoice', ?::text)"}, ?, ?)`);
		if (sqlite) {
			for (let i = 0; i < 400; i++)
				await exposure(
					`noise-exposure-${i}`,
					"org-lighthouse",
					"river",
					`noise-card-${i}`,
					earlier,
					expiry,
				);
			for (let i = 0; i < 4000; i++)
				await event(
					`noise-${i}`,
					"org-lighthouse",
					"river",
					`noise-${i}`,
					"personal",
					"river",
					"other_surface",
					"card",
					"later",
					now,
					now,
				);
		} else {
			await prepare(`
				INSERT INTO decision_exposures
					(id, organization_id, actor_id, card_id, session_id, class_id, snapshot, context, occurred_at, expires_at)
				SELECT 'noise-exposure-' || i, 'org-lighthouse', 'river', 'noise-card-' || i,
					'session', 'review', '{}', '{}', ?, ?
				FROM generate_series(0, 399) i
			`)(earlier, expiry);
			await prepare(`
				INSERT INTO learning_interaction_events
					(id, organization_id, actor_type, actor_id, client_event_id, event_kind, scope_kind, scope_id, surface, target_id, metadata, occurred_at, created_at)
				SELECT 'noise-' || i, 'org-lighthouse', 'user', 'river', 'noise-' || i,
					'rejected', 'personal', 'river', 'other_surface', 'card',
					jsonb_build_object('decisionChoice', 'later'), ?, ?
				FROM generate_series(0, 3999) i
			`)(now, now);
		}
		await exposure("old", "org-lighthouse", "river", "card", earlier, expiry);
		await exposure(
			"latest",
			"org-lighthouse",
			"river",
			"card",
			"2026-10-20T11:00:00.000Z",
			expiry,
		);
		await exposure(
			"other-tenant",
			"org-harbor",
			"river",
			"card",
			earlier,
			expiry,
		);
		await exposure(
			"other-person",
			"org-lighthouse",
			"lake",
			"card",
			earlier,
			expiry,
		);
		await exposure("future", "org-lighthouse", "river", "card", expiry, expiry);
		await exposure(
			"expired",
			"org-lighthouse",
			"river",
			"expired",
			earlier,
			earlier,
		);
		await event(
			"later",
			"org-lighthouse",
			"river",
			"later",
			"personal",
			"river",
			"decision_deck",
			"card",
			"later",
			now,
			now,
		);
		await event(
			"expired",
			"org-lighthouse",
			"river",
			"expired",
			"personal",
			"river",
			"decision_deck",
			"expired",
			"later",
			now,
			now,
		);
		await event(
			"wrong-scope",
			"org-lighthouse",
			"river",
			"wrong-scope",
			"personal",
			"lake",
			"decision_deck",
			"card",
			"later",
			now,
			now,
		);
		await event(
			"approve",
			"org-lighthouse",
			"river",
			"approve",
			"personal",
			"river",
			"decision_deck",
			"card",
			"approve",
			now,
			now,
		);

		const rows = await listUnlabelledDecisionDeferrals(db, now);
		expect(rows.map((row) => [row.eventId, row.exposureId])).toEqual([
			["later", "latest"],
			["later", "old"],
		]);
		if (sqlite) {
			const plan = sqlite
				.prepare(`EXPLAIN QUERY PLAN ${query}`)
				.all("personal", "decision_deck", now, 50)
				.map((row) => String(row.detail));
			// Feedback first (an exposure-first plan rereads it per exposure), reached
			// through the surface index rather than a scan of every learning event.
			expect(plan[0]).toBe(
				"SEARCH learning_interaction_events USING INDEX idx_learning_event_surface_occurred (surface=?)",
			);
			expect(
				plan.filter((line) => line.includes("learning_interaction_events")),
			).toHaveLength(1);
			expect(
				plan.some((line) => line.includes("SCAN learning_interaction_events")),
			).toBe(false);
			expect(
				plan.some((line) =>
					line.includes(
						"SEARCH decision_exposures USING INDEX idx_decision_exposure_org_actor_card (organization_id=? AND actor_id=? AND card_id=?)",
					),
				),
			).toBe(true);
			expect(
				plan.some((line) => line.includes("SCAN decision_exposures")),
			).toBe(false);
			expect(
				plan.some((line) =>
					/SEARCH l USING (?:COVERING )?INDEX \S+ \(id=\?\)/.test(line),
				),
			).toBe(true);
			expect(
				plan.some((line) => line.includes("idx_learning_event_scope")),
			).toBe(false);
		}
		expect(
			(await listUnlabelledDecisionDeferrals(db, now, 1)).map(
				(row) => row.exposureId,
			),
		).toEqual(["latest"]);

		await insertDecisionOutcomeLabel(db, {
			id: "org-lighthouse:later:immediate",
			organizationId: "org-lighthouse",
			actorId: "river",
			cardId: "card",
			classId: "review",
			window: "immediate",
			outcome: {
				label: "later",
				evidenceSource: "browser_report",
				exposureId: "latest",
				receiptId: "later",
				decidedAt: now,
				reason: null,
				laterToDecisionMs: null,
			},
			observedAt: now,
			dueAt: now,
			expiresAt: expiry,
		});
		expect(await listUnlabelledDecisionDeferrals(db, now)).toEqual([]);
	},
);
