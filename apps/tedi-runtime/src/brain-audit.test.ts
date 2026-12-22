import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { auditMemoryGraph } from "@tedix/db/queries/memory-audit";
import { memoryFacts } from "@tedix/db/schema/memory-facts";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { tableDdl } from "@tedix/db/test/schema-ddl";

const sqlite = new DatabaseSync(":memory:");
try {
	for (const ddl of tableDdl(memoryFacts, { foreignKeys: false }))
		sqlite.exec(ddl);
	const insert = sqlite.prepare(`
		INSERT INTO memory_facts
		(id, organization_id, tedi_id, topic_key, archived_at, review_status, metadata, content, fact_type)
		VALUES (?, ?, ?, ?, ?, ?, json_object('producer', ?), 'audit fact', 'decision')
	`);
	insert.run("mine", "org", "me", " ", null, "pending", "observer");
	// SQLite keeps this as text because of the trailing nonbreaking space.
	sqlite
		.prepare("UPDATE memory_facts SET confidence = ? WHERE id = 'mine'")
		.run("0.7\u00a0");
	insert.run("other-producer", "org", "me", null, null, "pending", "writer");
	insert.run("confirmed", "org", "me", null, null, "confirmed", "observer");
	insert.run(
		"archived",
		"org",
		"me",
		null,
		"2026-01-01",
		"pending",
		"observer",
	);
	insert.run("my-topic", "org", "me", "key", null, "pending", "observer");
	insert.run("peer", "org", "peer", null, null, "pending", "observer");
	insert.run(
		"private-topic",
		"org",
		"peer",
		"key",
		null,
		"pending",
		"observer",
	);
	insert.run(
		"org-topic",
		"org",
		null,
		"key",
		"2026-01-01",
		"pending",
		"observer",
	);
	insert.run("foreign", "other", "me", null, null, "pending", "observer");
	insert.run(
		"foreign-topic",
		"other",
		null,
		"key",
		null,
		"pending",
		"observer",
	);

	const deps = {
		db: createD1Facade(sqlite),
		organizationId: "org",
		tediId: "me",
	};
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
	assert.equal(self.facts[0]?.confidence, 0.7);
	assert.equal(self.filters.limit, 100);
	assert.equal(self.filters.offset, 0);
	assert.equal(self.nextOffset, null);
	assert.equal(self.counts.total, 1);
	// The quality count includes other producers, but only within the same scope.
	assert.equal(self.counts.activePendingMissingTopicKey, 2);

	const visible = await auditMemoryGraph(deps, {
		scope: "visible",
		topic_key_state: "present",
		include_archived: true,
	});
	assert.deepEqual(visible.facts.map((fact) => fact.id).sort(), [
		"my-topic",
		"org-topic",
	]);
} finally {
	sqlite.close();
}
