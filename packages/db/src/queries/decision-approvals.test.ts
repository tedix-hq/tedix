import { createMigratedPostgres } from "../test/test-postgres";
import { expect, it, onTestFinished } from "vite-plus/test";
import { listUnlabelledDecisionApprovals } from "./decision-label-sweep";

it("looks up exposures by tenant, actor and card for each resolved approval", async () => {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
				INSERT INTO organizations (id, name, slug) VALUES
					('org-lighthouse','Lighthouse','lighthouse'), ('org-harbor','Harbor','harbor');
				INSERT INTO tedis (id, organization_id, name, slug)
					VALUES ('tedi','org-lighthouse','Reviewer','reviewer');
			`);
	const now = "2026-10-21T12:00:00.000Z";
	const earlier = "2026-10-21T10:00:00.000Z";
	const expiry = "2026-11-21T12:00:00.000Z";
	const approval = (...params: string[]) =>
		engine.query(
			`INSERT INTO tedi_approval_requests
 (id,tedi_id,org_id,action_type,description,payload,status,created_at,expires_at,resolved_at,resolved_by)
 VALUES ($1, 'tedi', 'org-lighthouse','review','Review','{}',$2, $3, $4, $5, 'river')`,
			params,
		);
	const exposure = (...params: string[]) =>
		engine.query(
			`INSERT INTO decision_exposures
 (id,organization_id,actor_id,card_id,session_id,class_id,snapshot,context,occurred_at,expires_at)
 VALUES ($1, $2, $3, $4, 'session','review','{}','{}',$5,$6)`,
			params,
		);
	const limit = 2;
	for (let i = 0; i < limit; i++) {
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
	expect(
		(await listUnlabelledDecisionApprovals(db, now, limit))
			.map((r) => r.exposureId)
			.sort(),
	).toEqual(["match", "match-again"]);
	// A lower time bound only leaves out approvals resolved before it.
	expect(
		(await listUnlabelledDecisionApprovals(db, now, 50, now))
			.map((r) => r.exposureId)
			.sort(),
	).toEqual(["match", "match-again"]);
	expect(await listUnlabelledDecisionApprovals(db, now, 50, expiry)).toEqual(
		[],
	);
	await engine.query(
		`INSERT INTO decision_outcome_labels
			(id,organization_id,actor_id,card_id,class_id,"window",outcome,observed_at,due_at,expires_at)
			VALUES ('org-lighthouse:target:immediate','org-lighthouse','river','approval:target','review','immediate','{"label":"unchanged_approval"}',$1,$2,$3)`,
		[now, now, expiry],
	);
	expect(await listUnlabelledDecisionApprovals(db, now)).toEqual([]);
});
