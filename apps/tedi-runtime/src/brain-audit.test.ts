import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import {
	auditMemoryGraph,
	type BrainAuditInput,
} from "@tedix/db/queries/memory-audit";
import { memoryFacts } from "@tedix/db/schema/memory-facts";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { runtimeCorePostgres } from "../test/core-postgres";

const organizationId = "org";
const tediId = "me";

{
	await using postgres = await runtimeCorePostgres();
	await postgres.engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org', 'Fixture', 'fixture'), ('other', 'Other fixture', 'other');
		INSERT INTO tedis (id, organization_id, name, slug)
		VALUES ('me', 'org', 'Caller', 'caller'), ('peer', 'org', 'Peer', 'peer');
		INSERT INTO memory_facts
			(id, organization_id, tedi_id, topic_key, archived_at, review_status, metadata, content, fact_type, visibility)
		SELECT id, org, tedi, topic, archived_at, review, jsonb_build_object('producer', producer),
			'audit fact', 'decision', CASE WHEN tedi IS NULL THEN 'org' ELSE 'private' END
		FROM (VALUES
			('mine',           'org',   'me',   ' ',  NULL,         'pending',   'observer'),
			('other-producer', 'org',   'me',   NULL, NULL,         'pending',   'writer'),
			('confirmed',      'org',   'me',   NULL, NULL,         'confirmed', 'observer'),
			('archived',       'org',   'me',   NULL, '2026-01-01', 'pending',   'observer'),
			('my-topic',       'org',   'me',   'key', NULL,        'pending',   'observer'),
			('peer-pending',   'org',   'peer', NULL, NULL,         'pending',   'observer'),
			('peer-topic',     'org',   'peer', 'key', NULL,        'pending',   'observer'),
			('org-pending',    'org',   NULL,   NULL, NULL,         'pending',   'observer'),
			('org-topic',      'org',   NULL,   'key', '2026-01-01','pending',   'observer'),
			('foreign-topic',  'other', NULL,   'key', NULL,        'pending',   'observer')
		) AS facts(id, org, tedi, topic, archived_at, review, producer);
	`);

	await withCoreStore(postgres.env, async () => {
		const deps = { db: coreQueryDb(postgres.env), organizationId, tediId };
		const self = await auditMemoryGraph(deps, {
			scope: "self",
			topic_key_state: "missing",
			review_status: "pending",
			producer: "observer",
			limit: 999,
			offset: -10,
		});
		assert.deepEqual(
			self.facts.map((fact) => fact.id),
			["mine"],
		);
		assert.deepEqual(self.facts[0]?.metadata, { producer: "observer" });
		assert.equal(self.filters.limit, 100);
		assert.equal(self.filters.offset, 0);
		assert.equal(self.nextOffset, null);
		assert.equal(self.counts.total, 1);
		// The quality count includes the writer's pending fact within self scope.
		assert.equal(self.counts.activePendingMissingTopicKey, 2);

		const visibleFilter = {
			scope: "visible",
			topic_key_state: "present",
		} satisfies BrainAuditInput;
		const active = await auditMemoryGraph(deps, visibleFilter);
		assert.deepEqual(
			active.facts.map((fact) => fact.id),
			["my-topic"],
		);
		const withArchived = await auditMemoryGraph(deps, {
			...visibleFilter,
			include_archived: true,
		});
		assert.deepEqual(withArchived.facts.map((fact) => fact.id).sort(), [
			"my-topic",
			"org-topic",
		]);
	});
}

const sqlite = new DatabaseSync(":memory:");
try {
	for (const ddl of tableDdl(memoryFacts, { foreignKeys: false }))
		sqlite.exec(ddl);
	// SQLite stores this confidence as text because of the trailing nonbreaking space.
	sqlite
		.prepare(`
		INSERT INTO memory_facts
			(id, organization_id, tedi_id, confidence, content, fact_type)
		VALUES ('mine', ?, ?, ?, 'audit fact', 'decision')
	`)
		.run(organizationId, tediId, "0.7\u00a0");

	const result = await auditMemoryGraph({
		db: createD1Facade(sqlite),
		organizationId,
		tediId,
	});
	assert.equal(result.facts[0]?.confidence, 0.7);
} finally {
	sqlite.close();
}
