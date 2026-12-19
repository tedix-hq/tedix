import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { createDbQueryClient } from "../../query-client";
import { osBlueprintRevisions, osBlueprints } from "../../schema/os-blueprints";
import { osGadgetRevisions, osGadgets } from "../../schema/os-gadgets";
import { osWorkspaces, osWorkspaceResources } from "../../schema/os-workspaces";
import { createD1Facade } from "../../test/d1-facade";
import { schemaDdl } from "../../test/schema-ddl";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	instantiateOsBlueprint,
	prepareOsBlueprintWorkspace,
} from "./instantiate";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id, name, slug) VALUES ('org-1', 'Org', 'org-1')",
	);
	return db;
}

// D1 caps bound parameters per statement; this leg checks the chunked writes.
function d1Fixture() {
	const sqlite = new DatabaseSync(":memory:");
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
		),
	);
	onTestFinished(() => sqlite.close());
	return createDbQueryClient(createD1Facade(sqlite));
}

const now = "2026-08-13T17:00:00.000Z";
const creator = {
	organizationId: "org-1",
	createdByKind: "user" as const,
	createdById: "u-1",
	createdAt: now,
};

function params(gadgetCount: number) {
	const gadgets = [];
	const revisions = [];
	for (let index = 0; index < gadgetCount; index++) {
		const gadgetId = `gd-${index}`;
		const revisionId = `rev-${index}`;
		gadgets.push({
			...creator,
			id: gadgetId,
			workspaceId: "ws-1",
			name: `Gadget ${index}`,
			currentRevisionId: revisionId,
			sourceBlueprintRevisionId: "bprev-1",
			updatedAt: now,
		});
		revisions.push({
			...creator,
			id: revisionId,
			gadgetId,
			revision: 1,
			manifest: '{"entry":"main.ts","capabilities":[]}',
		});
	}
	return {
		workspace: {
			...creator,
			id: "ws-1",
			name: "Sales Pod",
			sourceBlueprintId: "bp-1",
			sourceBlueprintRevisionId: "bprev-1",
			sourceBlueprintRevisionNumber: 1,
			instantiationPreflight: '{"status":"ready"}',
			updatedAt: now,
		},
		gadgets,
		revisions,
	};
}

function galleryImport() {
	return {
		blueprintCopy: {
			blueprint: {
				...creator,
				id: "bp-1",
				name: "Imported Pod",
				status: "published" as const,
				currentRevisionId: "bprev-1",
				updatedAt: now,
			},
			revision: {
				...creator,
				id: "bprev-1",
				blueprintId: "bp-1",
				revision: 1,
				definition: '{"gadgets":[],"requirements":null}',
				publishedAt: now,
			},
		},
	};
}

describe("os blueprint instantiation", () => {
	it("reuses only its matching prepared directory before committing the remaining rows", async () => {
		const db = await fixture();
		const input = params(1);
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
		expect(await db.select().from(coreTable(db, osGadgets))).toMatchObject([
			{ workspaceId: workspace.id },
		]);
	});

	it.each(["d1", "postgres"] as const)(
		"returns the gallery copy and every gadget and revision within D1's bind limit (%s)",
		async (store) => {
			const db = store === "d1" ? d1Fixture() : await fixture();
			const input = { ...params(15), ...galleryImport() };
			const last = input.revisions.length - 1;
			input.revisions[last]!.manifest =
				'{"entry":"tedix:runtime/v1","config":{"triggers":[]}}';
			const result = await instantiateOsBlueprint(db, input);
			expect(result.blueprintCopy).toMatchObject({
				blueprint: { id: "bp-1", currentRevisionId: "bprev-1" },
				revision: { id: "bprev-1", blueprintId: "bp-1" },
			});
			expect(result.workspace).toMatchObject({
				sourceBlueprintId: "bp-1",
				sourceBlueprintRevisionId: "bprev-1",
				sourceBlueprintRevisionNumber: 1,
				instantiationPreflight: '{"status":"ready"}',
			});
			expect(result.gadgets).toHaveLength(15);
			expect(result.revisions).toHaveLength(15);
			expect(result.gadgets[last]).toMatchObject({
				sourceBlueprintRevisionId: "bprev-1",
				currentRevisionId: "rev-14",
				hasRuntimeTriggers: true,
			});
			expect(result.revisions[last]).toMatchObject({
				id: "rev-14",
				gadgetId: "gd-14",
				revision: 1,
			});
		},
	);

	it.each(["direct", "provisioning"] as const)(
		"rejects %s document writes before creating the workspace",
		async (source) => {
			const db = await fixture();
			const outputs = [
				{
					...creator,
					id: "doc-1",
					workspaceId: "ws-1",
					kind: "document" as const,
					title: "Notes",
				},
			];
			const documents =
				source === "direct"
					? { outputs }
					: {
							provisioning: {
								projects: [],
								epics: [],
								items: [],
								relations: [],
								epicItems: [],
								projectLinks: [],
								schedules: [],
								outputs,
								outputRevisions: [],
							},
						};
			await expect(
				instantiateOsBlueprint(db, { ...params(0), ...documents }),
			).rejects.toThrow("workspace object service");
			expect(await db.select().from(coreTable(db, osWorkspaces))).toEqual([]);
		},
	);

	it("supports a gadgetless blueprint", async () => {
		const db = await fixture();
		expect(await instantiateOsBlueprint(db, params(0))).toMatchObject({
			workspace: { id: "ws-1" },
			gadgets: [],
			revisions: [],
		});
	});

	it("rolls the blueprint copy back with a lost workspace-name race", async () => {
		const db = await fixture();
		const input = { ...params(1), ...galleryImport() };
		await db.insert(coreTable(db, osWorkspaces)).values({
			...input.workspace,
			id: "ws-existing",
		});
		await expect(instantiateOsBlueprint(db, input)).rejects.toThrow(/unique/i);
		for (const table of [osBlueprints, osBlueprintRevisions, osGadgets]) {
			expect(await db.select().from(coreTable(db, table))).toEqual([]);
		}
	});
});
