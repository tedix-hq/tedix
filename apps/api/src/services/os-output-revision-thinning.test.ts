import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { OS_OUTPUT_AUTOSAVE_NOTE } from "@tedix/api-contract/utils/os-output-limits";
import { createDbQueryClient } from "@tedix/db/query-client";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import {
	osOutputRevisions,
	osOutputs,
} from "@tedix/db/tenant-store/outputs-schema";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createDurableSqliteFixture } from "@tedix/db/test/durable-sqlite-fixture";
import { createTenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import {
	executeOutputQuery,
	type WorkspaceOutputRuntime,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import { unreferencedObjectOutputRevisions } from "@tedix/db/queries/os-workspaces/output-revision-thinning";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	OUTPUT_THINNING_STATE_KEY,
	runOutputRevisionThinningTick,
} from "./os-output-revision-thinning";

const DAY = "2026-11-11";
const now = new Date("2026-11-12T14:00:00.000Z");
const apiUrl = "https://api.example.test";

function createFixture() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'Example', 'example');
		INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id) VALUES ('ws-1', 'org-1', 'Notes', 'user', 'u1');
	`);
	// The workspace store holding the file and its revisions.
	const revisionSqlite = new DatabaseSync(":memory:");
	revisionSqlite.exec(
		"CREATE TABLE organizations (id TEXT PRIMARY KEY); INSERT INTO organizations VALUES ('org-1');",
	);
	revisionSqlite.exec(schemaDdl(osWorkspaces, osOutputs, osOutputRevisions));
	revisionSqlite
		.prepare(
			"INSERT INTO os_outputs (id, organization_id, workspace_id, kind, title, status, current_revision_id, created_by_kind, created_by_id, created_at, updated_at) VALUES ('file', 'org-1', 'ws-1', 'document', 'Notes', 'active', ?, 'user', 'u1', ?, ?)",
		)
		.run("current", `${DAY}T12:00:00.000Z`, DAY);
	const tenant = createTenantStoreDb(
		createDurableSqliteFixture(revisionSqlite),
	);
	const runtime: Pick<WorkspaceOutputRuntime, "outputQuery"> = {
		outputQuery: (async (scope, query) =>
			executeOutputQuery(
				tenant,
				scope,
				query.op === "thin"
					? {
							...query,
							revisionIds: await unreferencedObjectOutputRevisions(
								db,
								{ ...scope, outputId: query.outputId },
								query.revisionIds,
								query.exportOrigin,
							),
						}
					: query,
			)) as WorkspaceOutputRuntime["outputQuery"],
	};
	const db = createDbQueryClient(createD1Facade(sqlite));
	const objects = new Map<string, ArrayBuffer>();
	const bucket = {
		async put(key: string, value: ArrayBuffer) {
			objects.set(key, value);
		},
		async get(key: string) {
			const value = objects.get(key);
			return value ? { arrayBuffer: async () => value } : null;
		},
		async delete(keys: string | string[]) {
			for (const key of Array.isArray(keys) ? keys : [keys])
				objects.delete(key);
		},
	};
	const arm = () =>
		bucket.put(
			OUTPUT_THINNING_STATE_KEY,
			new TextEncoder().encode('{"version":1,"mode":"apply"}')
				.buffer as ArrayBuffer,
		);
	let number = 0;
	/** One revision; `at` is a time of day, `by` a person or `agent`. */
	const save = (
		id: string,
		at: string,
		row: {
			by?: string;
			note?: string | null;
			skillRunId?: string;
			bodyKey?: string;
		} = {},
	) => {
		const by = row.by ?? "u1";
		const authorKind = by === "agent" ? "tedi" : "user";
		const createdAt = `${DAY}T${at}.000Z`;
		const note = row.note === undefined ? OS_OUTPUT_AUTOSAVE_NOTE : row.note;
		const bodyKey = row.bodyKey ?? `body-${id}`;
		revisionSqlite
			.prepare(
				"INSERT INTO os_output_revisions (id, organization_id, output_id, revision, content, note, created_by_kind, created_by_id, created_at, skill_run_id, content_sha256, content_bytes, body_r2_key) VALUES (?, 'org-1', 'file', ?, '', ?, ?, ?, ?, ?, ?, 100, ?)",
			)
			.run(
				id,
				++number,
				note,
				authorKind,
				by,
				createdAt,
				row.skillRunId ?? null,
				`sha-${id}`,
				bodyKey,
			);
		sqlite
			.prepare(
				"INSERT INTO workspace_output_index (id, revision, revision_id, is_current, organization_id, workspace_id, output_id, output_kind, title, status, output_created_by_kind, output_created_by_id, output_created_at, revision_created_by_kind, revision_created_by_id, revision_created_at, skill_run_id, note, content_bytes, body_r2_key, updated_at) VALUES (?1, ?2, ?3, 0, 'org-1', 'ws-1', 'file', 'document', 'Notes', 'active', 'user', 'u1', ?6, ?4, ?5, ?6, ?7, ?8, 100, ?9, ?6)",
			)
			.run(
				`file:${number}`,
				number,
				id,
				authorKind,
				by,
				createdAt,
				row.skillRunId ?? null,
				note,
				bodyKey,
			);
	};
	const kept = () =>
		(
			revisionSqlite
				.prepare("SELECT id FROM os_output_revisions ORDER BY revision")
				.all() as { id: string }[]
		).map((row) => row.id);
	const indexed = () =>
		(
			sqlite
				.prepare(
					"SELECT revision_id FROM workspace_output_index ORDER BY revision",
				)
				.all() as { revision_id: string }[]
		).map((row) => row.revision_id);
	const tick = (at = now) =>
		runOutputRevisionThinningTick({
			db,
			bucket,
			now: at,
			apiUrl,
			runtime,
		});
	return {
		sqlite,
		revisionSqlite,
		runtime,
		arm,
		save,
		kept,
		indexed,
		tick,
		objects,
	};
}

/** A morning of editing: who saved what, and when. */
function morning(f: ReturnType<typeof createFixture>) {
	f.save("first", "12:00:01");
	// 12:00 to 12:10, one person.
	f.save("a1", "12:00:10");
	f.save("a2", "12:01:00");
	f.save("a3", "12:05:00");
	f.save("a4", "12:09:59");
	// 12:10 to 12:20: auto-saves, a save someone asked for, a second person.
	f.save("b1", "12:11:00");
	f.save("b2", "12:15:00");
	f.save("asked", "12:16:00", { note: "Saved from workspace app" });
	f.save("c1", "12:17:00", { by: "u2" });
	f.save("c2", "12:18:00", { by: "u2" });
	f.save("agent", "12:18:30", { by: "agent", note: OS_OUTPUT_AUTOSAVE_NOTE });
	f.save("run", "12:18:40", { skillRunId: "run-1" });
	f.save("b3", "12:19:00");
	// Within the last day: kept whatever they are.
	f.save("young1", "15:10:00");
	f.save("young2", "15:11:00");
	f.save("current", "15:12:00");
}

describe("thinning auto-save revisions", () => {
	it("preserves history until armed, then thins only older auto-saves", async () => {
		const f = createFixture();
		morning(f);
		const before = f.kept();
		await f.tick();
		expect(f.kept()).toEqual(before);
		expect(f.indexed()).toEqual(before);

		await f.arm();
		await f.tick();
		const retained = [
			"first", // the file's first revision
			"a4", // the last auto-save of 12:00 to 12:10
			"asked", // a save someone asked for
			"c2", // the second person's last auto-save of that window
			"agent", // written by an agent, whatever its note says
			"run", // written by a skill run
			"b3", // the first person's last auto-save of 12:10 to 12:20
			"young1",
			"young2",
			"current",
		];
		expect(f.kept()).toEqual(retained);
		expect(f.indexed()).toEqual(retained);
		// Revision numbers are not reused: the gaps stay, the newest is intact.
		const numbers = f.revisionSqlite
			.prepare(
				"SELECT revision FROM os_output_revisions WHERE output_id = 'file' ORDER BY revision",
			)
			.all()
			.map((row) => (row as { revision: number }).revision);
		expect(numbers).toEqual([1, 5, 8, 10, 11, 12, 13, 14, 15, 16]);
		// The next pass also thins the young saves once they age.
		await f.tick(new Date("2026-11-13T14:00:00.000Z"));
		const aged = retained.filter((id) => id !== "young1" && id !== "young2");
		expect(f.kept()).toEqual(aged);
		expect(f.indexed()).toEqual(aged);
	});

	it("deletes a stored body only when no workspace revision still references it", async () => {
		const f = createFixture();
		f.save("first", "12:00:00", { note: null });
		f.save("victim-1", "12:01:00", { bodyKey: "body-victim" });
		f.save("victim-2", "12:02:00", { bodyKey: "body-victim" });
		f.save("victim-3", "12:03:00", { bodyKey: "body-shared" });
		f.save("keep-1", "12:04:00", { bodyKey: "body-shared" });
		f.save("current", "15:00:00");
		f.objects.set("body-victim", new ArrayBuffer(1));
		const sharedBytes = [11, 22, 33];
		f.objects.set("body-shared", Uint8Array.from(sharedBytes).buffer);
		await f.arm();
		await f.tick();
		expect(f.kept()).toEqual(["first", "keep-1", "current"]);
		expect(f.objects.has("body-victim")).toBe(false);
		expect(f.objects.get("body-shared")).toEqual(
			Uint8Array.from(sharedBytes).buffer,
		);
	});

	it("keeps every revision something points at", async () => {
		const f = createFixture();
		const pinned = [
			"activity",
			"share",
			"proposal-base",
			"proposal-result",
			"run",
			"review",
			"evidence-id",
			"evidence-export",
		];
		f.save("first", "12:00:00");
		for (const [index, id] of pinned.entries()) {
			f.save(id, `12:01:0${index}`);
		}
		f.save("unprotected", "12:02:00");
		f.save("current", "12:03:00");
		f.sqlite.exec(`
			INSERT INTO workspace_activity (organization_id, workspace_id, seq, kind, entity_id, revision, actor_kind, actor_id, change_record_id, occurred_at, applied_at) VALUES ('org-1', 'ws-1', 1, 'output.saved', 'file', 2, 'user', 'u1', 'activity', '${DAY}', '${DAY}');
			INSERT INTO os_share_links (id, organization_id, resource_type, resource_id, token_hash, created_by_kind, created_by_id, pinned_revision_id) VALUES ('share-link', 'org-1', 'output', 'file', 'token', 'user', 'u1', 'share');
			INSERT INTO os_collaboration_proposals (id, organization_id, workspace_id, document_type, document_id, base_revision_id, base_revision, source_kind, source_id, content, created_by_kind, created_by_id, result_revision_id) VALUES
				('base', 'org-1', 'ws-1', 'output', 'file', 'proposal-base', 4, 'user', 'u1', '', 'user', 'u1', NULL),
				('result', 'org-1', 'ws-1', 'output', 'file', 'other', 1, 'user', 'u1', '', 'user', 'u1', 'proposal-result');
			INSERT INTO kernel_runtime_runs (id, organization_id, conversation_id, output_revision_id) VALUES ('run-1', 'org-1', 'conversation', 'run');
			INSERT INTO os_review_batches (id, organization_id, share_link_id, source_output_id, source_revision_id, title, cards, access_envelope, created_by_id, created_at) VALUES ('batch', 'org-1', 'share-link', 'file', 'review', 'Review', '[]', '{}', 'u1', '${DAY}');
			INSERT INTO work_evidence (id, work_item_id, org_id, claim_key, kind, uri, submitted_by_type, submitted_by_id, submitted_at) VALUES
				('evidence-a', 'work', 'org-1', 'proof', 'artifact', 'output://file/revisions/evidence-id', 'user', 'u1', '${DAY}'),
				('evidence-b', 'work', 'org-1', 'proof', 'artifact', '${apiUrl}/os-exports/file/rev-9.pdf', 'user', 'u1', '${DAY}');
		`);
		await f.arm();
		await f.tick();
		const retained = ["first", ...pinned, "current"];
		expect(f.kept()).toEqual(retained);
		expect(f.indexed()).toEqual(retained);
	});
});

describe("workspace owner fences", () => {
	it.each([
		{ reply: ["a1", "young1", 42], malformed: false },
		{ reply: { revisionIds: ["a1"] }, malformed: true },
	])(
		"checks the thinning reply before deleting index rows: $reply",
		async ({ reply, malformed }) => {
			const f = createFixture();
			morning(f);
			const before = f.indexed();
			const { outputQuery } = f.runtime;
			f.runtime.outputQuery = (async (scope, query) =>
				query.op === "thin"
					? reply
					: outputQuery(scope, query)) as WorkspaceOutputRuntime["outputQuery"];
			await f.arm();
			const tick = f.tick();
			if (malformed) {
				await expect(tick).rejects.toThrow(
					"Workspace thinning reply unavailable",
				);
				expect(f.indexed()).toEqual(before);
			} else {
				await tick;
				expect(f.indexed()).toEqual(before.filter((id) => id !== "a1"));
			}
		},
	);

	it("rechecks pins and current pointers added after candidate discovery", async () => {
		const f = createFixture();
		f.save("first", "12:00:00");
		f.save("late-pin", "12:01:00");
		f.save("new-current", "12:02:00");
		f.save("unprotected", "12:03:00");
		f.save("current", "12:04:00"); // Still the newest after the pointer moves.
		const { outputQuery } = f.runtime;
		f.runtime.outputQuery = (async (scope, query) => {
			if (query.op === "thin") {
				f.sqlite.exec(
					"INSERT INTO os_share_links (id, organization_id, resource_type, resource_id, token_hash, created_by_kind, created_by_id, pinned_revision_id) VALUES ('share-late', 'org-1', 'output', 'file', 'token-late', 'user', 'u1', 'late-pin')",
				);
				f.revisionSqlite.exec(
					"UPDATE os_outputs SET current_revision_id = 'new-current'",
				);
			}
			return outputQuery(scope, query);
		}) as WorkspaceOutputRuntime["outputQuery"];
		await f.arm();
		await f.tick();
		const retained = ["first", "late-pin", "new-current", "current"];
		expect(f.kept()).toEqual(retained);
		expect(f.indexed()).toEqual(retained);
	});
});
