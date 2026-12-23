import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import { pruneDecisionInstrumentation } from "../queries/decision-learning";
import { createMigratedPostgres } from "../test/test-postgres";

const now = "2026-12-23T00:00:00.000Z";
let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;

beforeAll(async () => {
	fixture = await createMigratedPostgres();
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Orchard', 'orchard'), ('other', 'Harbor', 'harbor');
		INSERT INTO projects (id, org_id, key, name, created_at) VALUES ('project', 'org', 'P', 'Project', '${now}');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi', 'org', 'Tedi', 'tedi'), ('other-tedi', 'other', 'Other', 'other');
		INSERT INTO external_agent_principals
			(id, organization_id, key, display_name, credential_binding_type, credential_binding_id, created_by_type, created_by_id)
		VALUES ('agent', 'org', 'agent', 'Agent', 'api_key', 'fixture-binding', 'system', 'tedix');
		INSERT INTO external_agent_sessions
			(id, organization_id, principal_id, external_session_key, harness, harness_version, model_provider, model_id, model_version, identity_source, started_at, last_seen_at)
		VALUES ('session', 'org', 'agent', 'codex:fixture', 'codex', '1', 'fixture', 'fixture', '1', 'explicit', '${now}', '${now}');
	`);
}, 120_000);

afterAll(() => fixture?.close());

test("project health records require a valid status and actor and are immutable", async () => {
	const { engine } = fixture;
	const insert = (
		id: string,
		status: string,
		actorType: string,
		actorId: string,
		sessionId: string | null = null,
		sessionKey: string | null = null,
	) =>
		engine.query(
			`INSERT INTO work_project_health_judgments
				(id, org_id, project_id, status, summary, actor_type, actor_id, actor_session_id, actor_external_session_key, observed_at)
			VALUES ($1, 'org', 'project', $2, 'Observation', $3, $4, $5, $6, $7)`,
			[id, status, actorType, actorId, sessionId, sessionKey, now],
		);
	await insert("health", "on_track", "system", "tedix");
	await insert("health-tedi", "at_risk", "tedi", "tedi");
	await insert(
		"health-agent",
		"paused",
		"external_agent",
		"agent",
		"session",
		"codex:fixture",
	);
	await expect(insert("bad", "unknown", "system", "tedix")).rejects.toThrow(
		"invalid project health status",
	);
	await expect(insert("bad", "on_track", "unknown", "tedix")).rejects.toThrow(
		"invalid health actor",
	);
	await expect(insert("bad", "on_track", "tedi", "other-tedi")).rejects.toThrow(
		"invalid health actor",
	);
	await expect(
		insert(
			"bad",
			"on_track",
			"external_agent",
			"agent",
			"session",
			"codex:wrong",
		),
	).rejects.toThrow("invalid health actor");
	await expect(
		engine.exec(
			"UPDATE work_project_health_judgments SET summary = 'Changed' WHERE id = 'health'",
		),
	).rejects.toThrow("health judgments are immutable");
	await expect(
		engine.exec(
			"DELETE FROM work_project_health_judgments WHERE id = 'health'",
		),
	).rejects.toThrow("health judgments are immutable");
});

test("decision observations reject rewrites and the retention job deletes only expired rows", async () => {
	const { db, engine } = fixture;
	await engine.exec(`
		INSERT INTO decision_exposures
			(id, organization_id, actor_id, card_id, session_id, class_id, snapshot, context, occurred_at, expires_at)
		SELECT id, 'org', 'person', 'card', 'session', 'class', '{}', '{}', '${now}', expiry
		FROM (VALUES ('expired', '${now}'), ('live', '2027-01-01T00:00:00.000Z')) AS sample(id, expiry);
		INSERT INTO decision_outcome_labels
			(id, organization_id, actor_id, card_id, class_id, "window", outcome, observed_at, due_at, expires_at)
		SELECT id, 'org', 'person', 'card', 'class', 'day_1', '{}', '${now}', '${now}', expiry
		FROM (VALUES ('expired', '${now}'), ('live', '2027-01-01T00:00:00.000Z')) AS sample(id, expiry);
	`);
	await expect(
		engine.exec(
			`UPDATE decision_exposures SET snapshot = '{"changed":true}' WHERE id = 'live'`,
		),
	).rejects.toThrow("Decision exposures are append-only");
	await expect(
		engine.exec(
			`UPDATE decision_outcome_labels SET outcome = '{"changed":true}' WHERE id = 'live'`,
		),
	).rejects.toThrow("Decision outcome labels are append-only");

	await pruneDecisionInstrumentation(db, now);
	expect(
		(await engine.query("SELECT id, snapshot FROM decision_exposures")).rows,
	).toEqual([{ id: "live", snapshot: {} }]);
	expect(
		(await engine.query("SELECT id, outcome FROM decision_outcome_labels"))
			.rows,
	).toEqual([{ id: "live", outcome: {} }]);
});

test("capability links require both endpoints in the link's organization", async () => {
	const { engine } = fixture;
	await engine.exec(`
		INSERT INTO org_capabilities (id, organization_id, name, slug, pace_layer, created_at)
		VALUES ('cap', 'org', 'Capability', 'capability', 'record', '${now}');
	`);
	const insert = (id: string, org: string, kind: string, target: string) =>
		engine.query(
			`INSERT INTO capability_links (id, capability_id, organization_id, entity_kind, entity_id, created_at)
			VALUES ($1, 'cap', $2, $3, $4, $5)`,
			[id, org, kind, target, now],
		);
	const scopeError =
		"capability link endpoints must belong to the same organization";
	await insert("link", "org", "tedi", "tedi");
	await expect(insert("bad", "org", "tedi", "other-tedi")).rejects.toThrow(
		scopeError,
	);
	await expect(insert("bad", "other", "tedi", "other-tedi")).rejects.toThrow(
		scopeError,
	);
	await expect(
		engine.exec(
			"UPDATE capability_links SET entity_id = 'other-tedi' WHERE id = 'link'",
		),
	).rejects.toThrow(scopeError);
	await expect(
		engine.exec(
			"UPDATE capability_links SET organization_id = 'other' WHERE id = 'link'",
		),
	).rejects.toThrow("capability link organization is immutable");
	await engine.exec(
		"UPDATE capability_links SET entity_kind = 'external_agent', entity_id = 'agent' WHERE id = 'link'",
	);
});

test("expertise endpoints must share an organization; metrics remain editable", async () => {
	const { engine } = fixture;
	await engine.exec(`
		INSERT INTO memory_domains (id, organization_id, name)
		VALUES ('domain', 'org', 'Local domain'), ('other-domain', 'other', 'Foreign domain');
		INSERT INTO tedi_expertise (id, tedi_id, domain_id) VALUES ('expertise', 'tedi', 'domain');
	`);
	const scopeError =
		"tedi expertise endpoints must belong to the same organization";
	await expect(
		engine.exec(
			"INSERT INTO tedi_expertise (id, tedi_id, domain_id) VALUES ('bad', 'tedi', 'other-domain')",
		),
	).rejects.toThrow(scopeError);
	await expect(
		engine.exec(
			"UPDATE tedi_expertise SET tedi_id = 'other-tedi' WHERE id = 'expertise'",
		),
	).rejects.toThrow(scopeError);
	expect(
		(
			await engine.query(
				"UPDATE tedi_expertise SET fact_count = 1 WHERE id = 'expertise'",
			)
		).affectedRows,
	).toBe(1);
});

test("new work needs a revision and spec edits advance both revision and version", async () => {
	const { engine } = fixture;
	await expect(
		engine.exec(
			`INSERT INTO work_items (id, org_id, title, created_at) VALUES ('bad', 'org', 'Bad', '${now}')`,
		),
	).rejects.toThrow("work item requires fresh admission spec revision");
	await engine.exec(
		`INSERT INTO work_items (id, org_id, title, created_at, admission_spec_revision) VALUES ('work', 'org', 'Work', '${now}', 'rev-1')`,
	);

	const update = (changes: string) =>
		engine.query(`UPDATE work_items SET ${changes} WHERE id = 'work'`);
	for (const value of ["legacy", " LEGACY ", "\tlegacy\n", "", " \t "]) {
		await expect(
			engine.query(
				"UPDATE work_items SET admission_spec_revision = $1 WHERE id = 'work'",
				[value],
			),
		).rejects.toThrow("work_items_valid_admission_revision");
	}
	const specError =
		"admission spec mutation requires fresh revision and version";
	await expect(update(`required_authorities = '["review"]'`)).rejects.toThrow(
		specError,
	);
	await expect(
		update(
			`required_authorities = '["review"]', admission_spec_revision = 'rev-2'`,
		),
	).rejects.toThrow(specError);
	await expect(
		update(`required_authorities = '["review"]', version = 2`),
	).rejects.toThrow(specError);
	await expect(
		update(
			"project_id = 'project', admission_spec_revision = 'legacy', version = 2",
		),
	).rejects.toThrow(specError);
	expect((await update("title = 'Edited'")).affectedRows).toBe(1);
	expect(
		(
			await update(
				`required_authorities = '["review"]', project_id = 'project', admission_spec_revision = 'rev-2', version = 2`,
			)
		).affectedRows,
	).toBe(1);
});
