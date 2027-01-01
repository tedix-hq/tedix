import { DatabaseSync } from "node:sqlite";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { describe, expect, it } from "vite-plus/test";
import { osWorkspaces } from "../../schema/os-workspaces";
import { tenantStoreMigrations } from "../../tenant-store/migrations";
import {
	type NewOsOutputRow,
	osOutputRevisions,
	osOutputs,
	tenantOsWorkspaceResources,
} from "../../tenant-store/outputs-schema";
import { createDurableSqliteFixture } from "../../test/durable-sqlite-fixture";
import { schemaDdl } from "../../test/schema-ddl";
import type { TenantStoreDb } from "./tenant-store";
import { createTenantStoreDb } from "./tenant-store";
import * as tenant from "./os-outputs";
import * as revisions from "./os-output-revisions";
import { executeOutputQuery } from "./output-rpc";

const BODY = '{"kind":"document","blocks":[]}';
const BODY_V2 =
	'{"kind":"document","blocks":[{"type":"paragraph","text":"v2"}]}';

const accountability = {
	organizationId: "org-1",
	createdByKind: "tedi" as const,
	createdById: "tedi-1",
	createdAt: "2026-08-13T18:00:00.000Z",
};

function tenantDb(): { sqlite: DatabaseSync; db: TenantStoreDb } {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			osWorkspaces,
			osOutputs,
			osOutputRevisions,
			tenantOsWorkspaceResources,
		),
	);
	return {
		sqlite,
		db: createTenantStoreDb(createDurableSqliteFixture(sqlite)),
	};
}

async function seedTenant(
	db: TenantStoreDb,
	fixtureNumber = 1,
	overrides: Partial<
		Pick<NewOsOutputRow, "workspaceId" | "folderPath" | "updatedAt">
	> = {},
) {
	const outputId = `out-${fixtureNumber}`;
	const revisionId = `rev-${fixtureNumber}`;
	return tenant.createOsOutput(
		db,
		{
			...accountability,
			id: outputId,
			workspaceId: "ws-1",
			kind: "document",
			title: "Launch brief",
			status: "active",
			currentRevisionId: revisionId,
			updatedAt: accountability.createdAt,
			...overrides,
		},
		{
			...accountability,
			id: revisionId,
			outputId,
			revision: 1,
			content: "",
			contentSha256: await sha256Hex(BODY),
			contentBytes: BODY.length,
			bodyR2Key: `org-1/outputs/${outputId}/${revisionId}`,
		},
	);
}

describe("workspace object outputs", () => {
	it("files a new upload into the folder that reads the same, as it is stored", async () => {
		const { db, sqlite } = tenantDb();
		const split = "Pl\u00e4ne".normalize("NFD");
		await seedTenant(db, 1, { folderPath: split });
		const { output } = await seedTenant(db, 2, {
			folderPath: "Pl\u00e4ne/Bau",
		});
		expect(output.folderPath).toBe(`${split}/Bau`);
		sqlite.close();
	});

	it("replays an exact transfer snapshot and rolls back a partial revision import", async () => {
		const source = tenantDb(),
			target = tenantDb();
		try {
			await seedTenant(source.db);
			const snapshot = (await revisions.snapshotOutput(source.db, {
				organizationId: "org-1",
				outputId: "out-1",
			}))!;
			snapshot.output.workspaceId = "ws-2";
			await revisions.importOutput(target.db, snapshot);
			expect(await revisions.importOutput(target.db, snapshot)).toEqual(
				snapshot.output,
			);
			await expect(
				revisions.importOutput(target.db, {
					...snapshot,
					output: { ...snapshot.output, title: "Conflicting file" },
				}),
			).rejects.toThrow("conflicts");
			const invalid = {
				output: { ...snapshot.output, id: "out-2", currentRevisionId: "rev-2" },
				revisions: [
					{ ...snapshot.revisions[0]!, outputId: "out-2", id: "rev-2" },
					{ ...snapshot.revisions[0]!, outputId: "out-2", id: "rev-3" },
				],
			};
			await expect(
				revisions.importOutput(target.db, invalid),
			).rejects.toThrow();
			expect(
				await tenant.getOsOutput(target.db, {
					organizationId: "org-1",
					outputId: "out-2",
				}),
			).toBeUndefined();
			expect(
				await revisions.getOsOutputRevision(target.db, {
					organizationId: "org-1",
					revisionId: "rev-2",
				}),
			).toBeUndefined();
		} finally {
			source.sqlite.close();
			target.sqlite.close();
		}
	});

	it("appends the next revision and leaves it current after a stale save", async () => {
		const t = tenantDb();
		await seedTenant(t.db);
		const params = {
			id: "rev-2",
			organizationId: "org-1",
			outputId: "out-1",
			bodyR2Key: "org-1/outputs/out-1/rev-2",
			contentSha256: await sha256Hex(BODY_V2),
			contentBytes: BODY_V2.length,
			note: "second draft",
			createdByKind: "tedi" as const,
			createdById: "tedi-1",
			expectedRevision: 1,
		};
		expect(await revisions.createOsOutputRevision(t.db, params)).toMatchObject({
			ok: true,
			revision: { id: "rev-2", revision: 2 },
		});
		expect(
			await revisions.createOsOutputRevision(t.db, { ...params, id: "rev-3" }),
		).toEqual({ ok: false, reason: "revision_conflict" });
		expect(
			await tenant.getOsOutput(t.db, {
				organizationId: "org-1",
				outputId: "out-1",
			}),
		).toMatchObject({ currentRevisionId: "rev-2" });
		expect(
			await revisions.getOsOutputRevision(t.db, {
				organizationId: "org-1",
				revisionId: "rev-3",
			}),
		).toBeUndefined();
		t.sqlite.close();
	});

	it("dedupes a byte-identical save on the digest alone", async () => {
		const t = tenantDb();
		await seedTenant(t.db);
		const params = {
			id: "rev-same",
			organizationId: "org-1",
			outputId: "out-1",
			bodyR2Key: "org-1/outputs/out-1/other-key",
			contentSha256: await sha256Hex(BODY),
			contentBytes: BODY.length,
			createdByKind: "user" as const,
			createdById: "u-1",
			expectedRevision: 1,
		};
		const same = await revisions.createOsOutputRevision(t.db, params);
		expect(same).toMatchObject({
			ok: true,
			output: { currentRevisionId: "rev-1" },
			revision: { id: "rev-1", revision: 1 },
		});
		expect(
			t.sqlite
				.prepare("SELECT count(*) AS count FROM os_output_revisions")
				.get(),
		).toEqual({ count: 1 });
		const autosave = {
			...params,
			id: "autosave",
			contentSha256: await sha256Hex(BODY_V2),
			note: "Automatic save",
		};
		await revisions.createOsOutputRevision(t.db, autosave);
		await revisions.createOsOutputRevision(t.db, {
			...autosave,
			id: "base",
			expectedRevision: 2,
			contentSha256: params.contentSha256,
		});
		const review = {
			...params,
			reviewedRevisionId: "autosave",
			note: "Comparison review: version 2 against version 3\nPart 1: Refused — Keep the original.",
			expectedRevision: 3,
		};
		expect(await revisions.createOsOutputRevision(t.db, review)).toMatchObject({
			ok: true,
			revision: { id: "rev-same", revision: 4, note: review.note },
		});
		expect(
			await revisions.createOsOutputRevision(t.db, { ...review, id: "stale" }),
		).toEqual({ ok: false, reason: "revision_conflict" });
		t.sqlite.exec(
			"UPDATE os_output_revisions SET created_at = '2026-08-13T18:00:00.000Z'",
		);
		expect(
			await revisions.thinOsOutputRevisions(
				t.db,
				{ organizationId: "org-1", workspaceId: "ws-1" },
				{
					outputId: "out-1",
					revisionIds: ["autosave", "base"],
					autosaveNote: "Automatic save",
					olderThan: "2026-08-14T18:00:00.000Z",
					dryRun: false,
				},
			),
		).toEqual([]);
	});

	it("excludes removed uploads before paging while keeping ordinary documents and revisions", async () => {
		const t = tenantDb();
		await seedTenant(t.db, 1);
		await seedTenant(t.db, 2, { folderPath: "Photos" });
		await t.db.insert(tenantOsWorkspaceResources).values({
			...accountability,
			id: "out-2",
			workspaceId: "ws-1",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "file",
			providerResourceId: "out-2",
			name: "Photo.png",
			status: "removed",
		});
		const rows = await tenant.listOsOutputs(
			t.db,
			"org-1",
			{ userIds: ["u-1"] },
			{ limit: 1 },
		);
		expect(rows.map((row) => row.id)).toEqual(["out-1"]);
		const scope = { organizationId: "org-1", workspaceId: "ws-1" };
		expect(
			await executeOutputQuery(t.db, scope, {
				op: "current",
				outputId: "out-2",
			}),
		).toBeUndefined();
		expect(
			await executeOutputQuery(t.db, scope, { op: "get", outputId: "out-2" }),
		).toMatchObject({ id: "out-2" });
		expect(
			t.sqlite.prepare("select count(*) as n from os_output_revisions").get(),
		).toEqual({ n: 2 });
		t.sqlite.close();
	});

	it("shows private outputs only to their owner within the organization", async () => {
		const t = tenantDb();
		await t.db.insert(osWorkspaces).values({
			id: "ws-private",
			organizationId: "org-1",
			name: "Robin (private)",
			visibility: "private",
			ownerUserId: "u-owner",
			createdByKind: "user",
			createdById: "u-owner",
		});
		await seedTenant(t.db, 1, { workspaceId: "ws-private" });
		const ids = async (organizationId: string, userId: string) =>
			(
				await tenant.listOsOutputs(t.db, organizationId, { userIds: [userId] })
			).map((output) => output.id);
		expect(await ids("org-1", "u-owner")).toEqual(["out-1"]);
		expect(await ids("org-1", "u-other")).toEqual([]);
		expect(await ids("org-2", "u-owner")).toEqual([]);
		t.sqlite.close();
	});

	it("archives and deletes inside org scope identically", async () => {
		const t = tenantDb();
		await seedTenant(t.db);
		expect(
			await tenant.updateOsOutput(
				t.db,
				{ organizationId: "org-2", outputId: "out-1" },
				{ status: "archived" },
			),
		).toBeUndefined();
		expect(
			await tenant.updateOsOutput(
				t.db,
				{ organizationId: "org-1", outputId: "out-1" },
				{ status: "archived" },
			),
		).toMatchObject({ status: "archived" });
		expect(
			await tenant.deleteOsOutput(t.db, {
				organizationId: "org-2",
				outputId: "out-1",
			}),
		).toBe(false);
		expect(
			await tenant.deleteOsOutput(t.db, {
				organizationId: "org-1",
				outputId: "out-1",
			}),
		).toBe(true);
		expect(
			await revisions.getOsOutputRevision(t.db, {
				organizationId: "org-1",
				revisionId: "rev-1",
			}),
		).toBeUndefined();
	});

	it("resolves revision metadata and workspace-scoped body keys", async () => {
		const t = tenantDb();
		await seedTenant(t.db);
		expect(
			await revisions.getOsOutputRevisionByNumber(t.db, {
				organizationId: "org-1",
				outputId: "out-1",
				revision: 1,
			}),
		).toMatchObject({ id: "rev-1", bodyR2Key: "org-1/outputs/out-1/rev-1" });
		const meta = await revisions.listOsOutputRevisions(t.db, {
			organizationId: "org-1",
			outputId: "out-1",
		});
		expect(meta).toHaveLength(1);
		expect(meta[0]).not.toHaveProperty("content");
		const scope = { organizationId: "org-1", workspaceId: "ws-1" };
		expect(
			await revisions.referencedOutputBodyKeys(t.db, scope, [
				"org-1/outputs/out-1/rev-1",
				"missing",
			]),
		).toEqual(new Set(["org-1/outputs/out-1/rev-1"]));
		expect(
			await revisions.referencedOutputBodyKeys(
				t.db,
				{ ...scope, workspaceId: "ws-2" },
				["org-1/outputs/out-1/rev-1"],
			),
		).toEqual(new Set());
	});

	it("rejects an inline revision on the tenant plane", async () => {
		const t = tenantDb();
		await expect(
			tenant.createOsOutput(
				t.db,
				{
					...accountability,
					id: "out-1",
					kind: "document",
					title: "x",
					status: "active",
					currentRevisionId: "r-1",
					updatedAt: accountability.createdAt,
				},
				{
					...accountability,
					id: "r-1",
					outputId: "out-1",
					revision: 1,
					content: BODY,
				},
			),
		).rejects.toThrow("TENANT_STORE_OUTPUT_BODY_INLINE");
	});
	it("points a revision at a rewritten body only from the body it had, inside its workspace", async () => {
		const t = tenantDb();
		await seedTenant(t.db);
		const scope = { organizationId: "org-1", workspaceId: "ws-1" };
		const previousSha256 = await sha256Hex(BODY);
		const rewritten = {
			contentSha256: await sha256Hex(BODY_V2),
			contentBytes: BODY_V2.length,
			bodyR2Key: "org-1/outputs/out-1/rewritten",
		};
		const rebody = (target: typeof scope, revisionId: string, from: string) =>
			executeOutputQuery(t.db, target, {
				op: "rebody",
				revisionId,
				previousSha256: from,
				...rewritten,
			});
		expect(await rebody(scope, "rev-1", "0".repeat(64))).toBe(false);
		expect(await rebody(scope, "missing", previousSha256)).toBe(false);
		expect(
			await rebody(
				{ ...scope, organizationId: "org-2" },
				"rev-1",
				previousSha256,
			),
		).toBe(false);
		await expect(
			rebody({ ...scope, workspaceId: "ws-2" }, "rev-1", previousSha256),
		).rejects.toThrow("Output is outside this workspace");
		expect(
			await revisions.getOsOutputRevision(t.db, {
				organizationId: "org-1",
				revisionId: "rev-1",
			}),
		).toMatchObject({ contentSha256: previousSha256 });
		expect(await rebody(scope, "rev-1", previousSha256)).toBe(true);
		expect(
			await revisions.getOsOutputRevision(t.db, {
				organizationId: "org-1",
				revisionId: "rev-1",
			}),
		).toMatchObject({ ...rewritten, content: "", revision: 1 });
		// A replay finds the body already moved.
		expect(await rebody(scope, "rev-1", previousSha256)).toBe(false);
	});

	it("lists pinned files ahead of newer files until unpinned", async () => {
		const { db, sqlite } = tenantDb();
		await seedTenant(db);
		// Pinning also changes recency, so keep the competing file ahead of that update.
		await seedTenant(db, 2, { updatedAt: "9999-12-31T00:00:00.000Z" });
		const scope = { organizationId: "org-1", workspaceId: "ws-1" };
		const ids = async () =>
			(await executeOutputQuery(db, scope, { op: "list" })).map(
				(row) => row.id,
			);
		const setPin = (pinnedAt: string | null) =>
			executeOutputQuery(db, scope, {
				op: "update",
				outputId: "out-1",
				patch: { pinnedAt },
			});

		expect(await ids()).toEqual(["out-2", "out-1"]);
		await setPin("2026-08-15T00:00:00.000Z");
		expect(await ids()).toEqual(["out-1", "out-2"]);
		await setPin(null);
		expect(await ids()).toEqual(["out-2", "out-1"]);
		sqlite.close();
	});

	it("renames only the exact folder subtree and returns its files to root on delete", async () => {
		const { db, sqlite } = tenantDb();
		const scope = { organizationId: "org-1", workspaceId: "ws-1" };
		const from = "📁 A_%";
		const to = "📁 B_%";
		const unaffected = [
			"📁 AX%/sub",
			"📁 a_%/sub",
			"📁 A_%x/sub",
			"📁 B_100/sub",
		];
		await seedTenant(db);
		await executeOutputQuery(db, scope, {
			op: "update",
			outputId: "out-1",
			patch: { folderPath: from },
		});
		await seedTenant(db, 2, { folderPath: `${from}/sub` });
		for (const [index, folderPath] of unaffected.entries()) {
			await seedTenant(db, index + 3, { folderPath });
		}
		const otherScope = { ...scope, workspaceId: "ws-2" };
		await seedTenant(db, 7, {
			workspaceId: otherScope.workspaceId,
			folderPath: from,
		});
		await seedTenant(db, 8, {
			workspaceId: otherScope.workspaceId,
			folderPath: to,
		});

		expect(
			await executeOutputQuery(db, scope, {
				op: "renameFolder",
				from,
				to,
			}),
		).toBe(2);
		expect(await executeOutputQuery(db, scope, { op: "folders" })).toEqual(
			[...unaffected, to, `${to}/sub`].sort((a, b) => a.localeCompare(b)),
		);

		expect(
			await executeOutputQuery(db, scope, {
				op: "deleteFolder",
				path: to,
			}),
		).toBe(2);
		expect(await executeOutputQuery(db, scope, { op: "list" })).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "out-1", folderPath: null }),
				expect.objectContaining({ id: "out-2", folderPath: null }),
			]),
		);
		expect(await executeOutputQuery(db, scope, { op: "folders" })).toEqual(
			[...unaffected].sort((a, b) => a.localeCompare(b)),
		);
		expect(await executeOutputQuery(db, otherScope, { op: "folders" })).toEqual(
			[from, to],
		);
		sqlite.close();
	});
});

it("adds pin and folder columns to a store that predates them", () => {
	const migrations = Object.entries(tenantStoreMigrations);
	const index = migrations.findIndex(([name]) =>
		name.endsWith("_spicy_dreaming_celestial"),
	);
	expect(index).toBeGreaterThan(0);
	const [, sql] = migrations[index]!;
	const sqlite = new DatabaseSync(":memory:");
	try {
		for (const [, migration] of migrations.slice(0, index)) {
			sqlite.exec(migration);
		}
		sqlite.exec(
			`INSERT INTO os_outputs (id, organization_id, workspace_id, kind, title, status, created_by_kind, created_by_id)
			 VALUES ('out-old', 'org-1', 'ws-1', 'document', 'Old file', 'active', 'user', 'u-1')`,
		);
		sqlite.exec(sql);
		const row = sqlite
			.prepare("SELECT pinned_at, folder_path FROM os_outputs WHERE id = ?")
			.get("out-old");
		expect(row).toEqual({ pinned_at: null, folder_path: null });
	} finally {
		sqlite.close();
	}
});

it("initializes the workspace directory idempotently", () => {
	const local = tenantDb();
	const row = {
		id: "ws-empty",
		organizationId: "org-1",
		name: "Empty",
		status: "active" as const,
		createdByKind: "user" as const,
		createdById: "owner",
		createdAt: "now",
		updatedAt: "now",
		visibility: "private" as const,
		ownerUserId: "owner",
		description: null,
		sourceBlueprintId: null,
		sourceBlueprintRevisionId: null,
		sourceBlueprintRevisionNumber: null,
		instantiationPreflight: null,
		previousBlueprintRevisionId: null,
		previousBlueprintRevisionNumber: null,
		previousInstantiationPreflight: null,
		blueprintDecision: null,
		iconUrl: null,
		defaultTediId: null,
		machineAccess: null,
		highestApprovalMode: null,
	};
	tenant.initializeWorkspaceDirectory(local.db, row);
	tenant.initializeWorkspaceDirectory(local.db, row);
	expect(local.db.select().from(osWorkspaces).all()).toHaveLength(1);
	local.sqlite.close();
});
