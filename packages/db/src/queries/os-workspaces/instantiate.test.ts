import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../../query-client";
import { osBlueprintRevisions, osBlueprints } from "../../schema/os-blueprints";
import { osGadgetRevisions, osGadgets } from "../../schema/os-gadgets";
import { osWorkspaces, osWorkspaceResources } from "../../schema/os-workspaces";
import {
	osOutputs,
	osOutputRevisions,
} from "../../tenant-store/outputs-schema";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import {
	instantiateOsBlueprint,
	prepareOsBlueprintWorkspace,
} from "./instantiate";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	// Every OS table is emitted from the Drizzle schema itself, so a column added
	// to any of them cannot drift away from what this fixture creates — which
	// matters most here, where the whole point is an all-or-nothing batch across
	// five tables. Only the `organizations` parent is stubbed.
	sqlite.exec(`
		PRAGMA foreign_keys = ON;
		CREATE TABLE organizations (id TEXT PRIMARY KEY NOT NULL);
		INSERT INTO organizations (id) VALUES ('org-1');
	`);
	sqlite.exec(
		schemaDdl(
			osWorkspaces,
			osGadgets,
			osGadgetRevisions,
			osBlueprints,
			osBlueprintRevisions,
			osWorkspaceResources,
			osOutputs,
			osOutputRevisions,
		),
	);
	return { db: createDbQueryClient(createD1Facade(sqlite)), sqlite };
}

function params(gadgetCount: number) {
	const now = "2026-08-13T17:00:00.000Z";
	const base = {
		organizationId: "org-1",
		createdByKind: "user" as const,
		createdById: "u-1",
		createdAt: now,
	};
	const gadgets = [];
	const revisions = [];
	for (let index = 0; index < gadgetCount; index++) {
		const gadgetId = `gd-${index}`;
		const revisionId = `rev-${index}`;
		gadgets.push({
			...base,
			id: gadgetId,
			workspaceId: "ws-1",
			name: `Gadget ${index}`,
			currentRevisionId: revisionId,
			sourceBlueprintRevisionId: "bprev-1",
			updatedAt: now,
		});
		revisions.push({
			...base,
			id: revisionId,
			gadgetId,
			revision: 1,
			manifest: '{"entry":"main.ts","capabilities":[]}',
		});
	}
	return {
		workspace: {
			...base,
			id: "ws-1",
			name: "Sales Pod",
			sourceBlueprintId: "bp-1",
			sourceBlueprintRevisionId: "bprev-1",
			sourceBlueprintRevisionNumber: 4,
			instantiationPreflight: '{"status":"ready"}',
			updatedAt: now,
		},
		gadgets,
		revisions,
	};
}

/** The gallery-import copy rows, written in the same batch as the workspace. */
function blueprintCopy(name = "Imported Pod") {
	const now = "2026-08-13T17:00:00.000Z";
	return {
		blueprint: {
			id: "bp-copy",
			organizationId: "org-1",
			name,
			description: "Imported from the gallery",
			status: "published" as const,
			visibility: "org" as const,
			currentRevisionId: "bprev-copy",
			createdByKind: "user" as const,
			createdById: "u-1",
			createdAt: now,
			updatedAt: now,
		},
		revision: {
			id: "bprev-copy",
			organizationId: "org-1",
			blueprintId: "bp-copy",
			revision: 1,
			definition: '{"gadgets":[],"requirements":null}',
			createdByKind: "user" as const,
			createdById: "u-1",
			createdAt: now,
			publishedAt: now,
		},
	};
}

describe("os blueprint instantiation", () => {
	it("reuses only its matching prepared directory before committing the remaining rows", async () => {
		const { db } = fixture();
		const input = params(2);
		const workspace = await prepareOsBlueprintWorkspace(db, input.workspace);
		expect(await prepareOsBlueprintWorkspace(db, input.workspace)).toEqual(
			workspace,
		);
		await expect(
			prepareOsBlueprintWorkspace(db, {
				...input.workspace,
				sourceBlueprintRevisionId: "another-revision",
			}),
		).rejects.toThrow("conflicts with its preparation");
		const result = await instantiateOsBlueprint(db, input, workspace);
		expect(result.workspace).toEqual(workspace);
		expect(result.gadgets).toHaveLength(2);
		expect(await db.select().from(osWorkspaces)).toHaveLength(1);
	});
	it("materializes workspace, gadgets, and revision-1 rows atomically with provenance", async () => {
		const { db } = fixture();
		// 15 gadgets forces multiple chunked statements inside the batch.
		const input = params(15);
		input.revisions[3]!.manifest =
			'{"entry":"tedix:runtime/v1","config":{"triggers":[]}}';
		const result = await instantiateOsBlueprint(db, input);
		expect(result.workspace).toMatchObject({
			name: "Sales Pod",
			sourceBlueprintId: "bp-1",
			sourceBlueprintRevisionId: "bprev-1",
			sourceBlueprintRevisionNumber: 4,
			instantiationPreflight: '{"status":"ready"}',
		});
		expect(result.gadgets[3]?.sourceBlueprintRevisionId).toBe("bprev-1");
		expect(result.gadgets).toHaveLength(15);
		expect(result.revisions).toHaveLength(15);
		expect(result.gadgets[3]).toMatchObject({
			name: "Gadget 3",
			currentRevisionId: "rev-3",
			hasRuntimeTriggers: true,
		});
		expect(result.revisions[3]).toMatchObject({
			gadgetId: "gd-3",
			revision: 1,
		});
	});

	it("rejects document rows before writing slots, apps or the gallery copy", async () => {
		const { db, sqlite } = fixture();
		const base = params(1);
		const creator = {
			organizationId: "org-1",
			createdByKind: "user" as const,
			createdById: "u-1",
			createdAt: base.workspace.createdAt,
		};
		await expect(
			instantiateOsBlueprint(db, {
				...base,
				blueprintCopy: blueprintCopy(),
				resources: [
					{
						...creator,
						id: "resource-1",
						workspaceId: "ws-1",
						slot: "notes",
						providerId: "tedix",
						connectionScope: "tenant",
						resourceType: "output",
						providerResourceId: "output-1",
						name: "Notes",
						updatedAt: creator.createdAt,
					},
				],
				outputs: [
					{
						...creator,
						id: "output-1",
						workspaceId: "ws-1",
						kind: "document",
						title: "Notes",
						currentRevisionId: "output-revision-1",
						updatedAt: creator.createdAt,
					},
				],
				outputRevisions: [
					{
						...creator,
						id: "output-revision-1",
						outputId: "missing-output",
						revision: 1,
						content: '{"kind":"document","blocks":[]}',
					},
				],
			}),
		).rejects.toThrow("workspace object service");
		for (const table of [
			"os_workspaces",
			"os_blueprints",
			"os_blueprint_revisions",
			"os_gadgets",
			"os_gadget_revisions",
			"os_workspace_resources",
			"os_outputs",
			"os_output_revisions",
		]) {
			expect(
				sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n,
			).toBe(0);
		}
	});

	it("rejects provisioning documents before the shared batch", async () => {
		const { db, sqlite } = fixture();
		await expect(
			instantiateOsBlueprint(db, {
				...params(0),
				provisioning: {
					projects: [],
					epics: [],
					items: [],
					relations: [],
					epicItems: [],
					projectLinks: [],
					schedules: [],
					outputs: [
						{
							id: "doc-1",
							organizationId: "org-1",
							workspaceId: "ws-1",
							kind: "document",
							title: "Notes",
							createdByKind: "user",
							createdById: "u-1",
						},
					],
					outputRevisions: [],
				},
			}),
		).rejects.toThrow("workspace object service");
		expect(
			sqlite.prepare("SELECT count(*) AS n FROM os_workspaces").get()?.n,
		).toBe(0);
	});

	it("supports a gadgetless blueprint", async () => {
		const { db } = fixture();
		const result = await instantiateOsBlueprint(db, params(0));
		expect(result.workspace.name).toBe("Sales Pod");
		expect(result.gadgets).toHaveLength(0);
		expect(result.revisions).toHaveLength(0);
	});

	it("writes a gallery blueprint copy in the same batch as the workspace", async () => {
		const { db, sqlite } = fixture();
		const result = await instantiateOsBlueprint(db, {
			...params(3),
			blueprintCopy: blueprintCopy(),
		});
		expect(result.blueprintCopy?.blueprint).toMatchObject({
			id: "bp-copy",
			status: "published",
			currentRevisionId: "bprev-copy",
		});
		expect(result.blueprintCopy?.revision).toMatchObject({ revision: 1 });
		expect(result.workspace.name).toBe("Sales Pod");
		expect(result.gadgets).toHaveLength(3);
		expect(
			(
				sqlite.prepare("SELECT count(*) AS n FROM os_blueprints").get() as {
					n: number;
				}
			).n,
		).toBe(1);
	});

	it("rolls the blueprint copy back with a lost workspace-name race", async () => {
		const { db, sqlite } = fixture();
		sqlite
			.prepare(
				// Timestamps are named explicitly: the schema's `datetime('now')`
				// default is a SQL default the DDL emitter deliberately does not
				// render, so a fixture row must supply its own.
				`INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
					VALUES ('ws-existing', 'org-1', 'Sales Pod', 'user', 'u-0', '2026-08-13T16:00:00.000Z', '2026-08-13T16:00:00.000Z')`,
			)
			.run();
		await expect(
			instantiateOsBlueprint(db, {
				...params(3),
				blueprintCopy: blueprintCopy(),
			}),
		).rejects.toThrow(/unique/i);
		// The copy is the first statement in the batch; D1 rolls the batch back as
		// a unit, so it cannot survive the workspace insert that failed after it.
		for (const table of [
			"os_blueprints",
			"os_blueprint_revisions",
			"os_gadgets",
		]) {
			expect(
				(
					sqlite.prepare(`SELECT count(*) AS n FROM ${table}`).get() as {
						n: number;
					}
				).n,
			).toBe(0);
		}
	});

	it("rolls the whole batch back when the workspace name is taken", async () => {
		const { db, sqlite } = fixture();
		sqlite
			.prepare(
				// Timestamps are named explicitly: the schema's `datetime('now')`
				// default is a SQL default the DDL emitter deliberately does not
				// render, so a fixture row must supply its own.
				`INSERT INTO os_workspaces (id, organization_id, name, created_by_kind, created_by_id, created_at, updated_at)
					VALUES ('ws-existing', 'org-1', 'Sales Pod', 'user', 'u-0', '2026-08-13T16:00:00.000Z', '2026-08-13T16:00:00.000Z')`,
			)
			.run();
		await expect(instantiateOsBlueprint(db, params(3))).rejects.toThrow(
			/unique/i,
		);
		const gadgetCount = sqlite
			.prepare("SELECT count(*) AS n FROM os_gadgets")
			.get() as { n: number };
		expect(gadgetCount.n).toBe(0);
	});
});
