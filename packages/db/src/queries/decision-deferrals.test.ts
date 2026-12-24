import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import {
	insertDecisionOutcomeLabel,
	listUnlabelledDecisionDeferrals,
} from "./decision-learning";

it("matches deferrals by tenant, recipient, time and unlabelled receipt", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
				INSERT INTO organizations (id, name, slug) VALUES
					('org-lighthouse','Lighthouse','lighthouse'), ('org-harbor','Harbor','harbor');
			`);
	const now = "2026-10-20T12:00:00.000Z";
	const earlier = "2026-10-20T10:00:00.000Z";
	const expiry = "2026-11-20T12:00:00.000Z";
	const exposure = (...params: string[]) =>
		engine.query(
			`INSERT INTO decision_exposures
		(id, organization_id, actor_id, card_id, session_id, class_id, snapshot, context, occurred_at, expires_at)
		VALUES ($1, $2, $3, $4, 'session', 'review', '{}', '{}', $5, $6)`,
			params,
		);
	const event = (...params: string[]) =>
		engine.query(
			`INSERT INTO learning_interaction_events
		(id, organization_id, actor_type, actor_id, client_event_id, event_kind, scope_kind, scope_id, surface, target_id, metadata, occurred_at, created_at)
		VALUES ($1, $2, 'user', $3, $4, 'rejected', $5, $6, $7, $8,
			jsonb_build_object('decisionChoice', $9::text), $10, $11)`,
			params,
		);
	await exposure(
		"other-card",
		"org-lighthouse",
		"river",
		"another-card",
		earlier,
		expiry,
	);
	await event(
		"other-surface",
		"org-lighthouse",
		"river",
		"other-surface",
		"personal",
		"river",
		"other_surface",
		"card",
		"later",
		now,
		now,
	);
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
});
