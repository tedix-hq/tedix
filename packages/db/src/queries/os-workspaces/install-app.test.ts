import { eq } from "drizzle-orm";
import { createOsBlueprintRevision } from "./blueprints";
import { createOsGadgetRevision } from "./gadget-revisions";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import {
	osBlueprints as d1OsBlueprints,
	osBlueprintRevisions as d1OsBlueprintRevisions,
} from "../../schema/os-blueprints";
import {
	osGadgets as d1OsGadgets,
	osGadgetCode as d1OsGadgetCode,
	osGadgetCodeBlobs as d1OsGadgetCodeBlobs,
} from "../../schema/os-gadgets";
import {
	osWorkspaceResources as d1OsWorkspaceResources,
	osWorkspaces as d1OsWorkspaces,
} from "../../schema/os-workspaces";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	installWorkspaceApp,
	publishWorkspaceAppTemplate,
	findWorkspaceOutputEditor,
	linkWorkspaceOutputEditor,
	type InstallWorkspaceAppParams,
} from "./install-app";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations(id, name, slug) VALUES ('org', 'Org', 'org')",
	);
	const base = {
		organizationId: "org",
		createdByKind: "user" as const,
		createdById: "user",
	};
	const params: InstallWorkspaceAppParams = {
		templateVersion: 1,
		blueprint: {
			...base,
			id: "blueprint",
			name: "Doc",
			currentRevisionId: "blueprint-revision",
		},
		blueprintRevision: {
			...base,
			id: "blueprint-revision",
			blueprintId: "blueprint",
			definition: '{"gadgets":[]}',
		},
		gadget: {
			...base,
			id: "app",
			workspaceId: "workspace",
			name: "Doc",
			currentRevisionId: "revision",
			sourceBlueprintRevisionId: "blueprint-revision",
		},
		revision: {
			...base,
			id: "revision",
			gadgetId: "app",
			revision: 1,
			manifest: "{}",
		},
		code: {
			organizationId: "org",
			revisionId: "revision",
			gadgetId: "app",
			files: '{"client.js":"","server.js":""}',
			codeLength: 0,
		},
		resource: {
			...base,
			id: "resource",
			workspaceId: "workspace",
			slot: "document",
			providerId: "tedix",
			connectionScope: "tenant",
			resourceType: "output",
			providerResourceId: "output",
			name: "Doc",
		},
	};
	await db.insert(coreTable(db, d1OsWorkspaces)).values({
		id: "workspace",
		name: "Docs",
		...base,
	});
	return {
		db,
		params,
		osBlueprints: coreTable(db, d1OsBlueprints),
		osBlueprintRevisions: coreTable(db, d1OsBlueprintRevisions),
		osGadgets: coreTable(db, d1OsGadgets),
		osGadgetCode: coreTable(db, d1OsGadgetCode),
		osGadgetCodeBlobs: coreTable(db, d1OsGadgetCodeBlobs),
		osWorkspaceResources: coreTable(db, d1OsWorkspaceResources),
	};
}

function templateDefinition(version: number, custom = false) {
	return JSON.stringify({
		gadgets: [
			{
				manifest: {
					config: { settings: { blueprintVersion: version, custom } },
				},
			},
		],
	});
}

function publication(params: InstallWorkspaceAppParams, version: number) {
	return {
		templateVersion: version,
		blueprint: params.blueprint,
		blueprintRevision: {
			...params.blueprintRevision,
			id: `bundled-${version}`,
			definition: templateDefinition(version),
		},
	};
}

type Db = Awaited<ReturnType<typeof fixture>>["db"];

function authorTemplate(
	db: Db,
	id: string,
	definition: string,
	expectedRevision: number,
) {
	return createOsBlueprintRevision(db, {
		id,
		organizationId: "org",
		blueprintId: "blueprint",
		definition,
		createdByKind: "user",
		createdById: "user",
		expectedRevision,
	});
}

async function currentTemplate(db: Db) {
	return (await db.select().from(coreTable(db, d1OsBlueprints)))[0]
		?.currentRevisionId;
}

describe("workspace app installation", () => {
	it("allocates bundle revisions after custom edits and preserves same-version custom publication on retry", async () => {
		const { db, params, osBlueprintRevisions, osGadgets } = await fixture();
		await installWorkspaceApp(db, params);
		const custom = templateDefinition(1, true);
		expect((await authorTemplate(db, "custom-2", custom, 1)).ok).toBe(true);
		await publishWorkspaceAppTemplate(db, publication(params, 2));
		let history = await db
			.select()
			.from(osBlueprintRevisions)
			.orderBy(osBlueprintRevisions.revision);
		expect(history.map((row) => row.revision)).toEqual([1, 2, 3]);
		expect(history.find((row) => row.id === "custom-2")?.definition).toBe(
			custom,
		);
		expect(await currentTemplate(db)).toBe("bundled-2");
		expect(
			(await db.select().from(osGadgets))[0]?.sourceBlueprintRevisionId,
		).toBe("blueprint-revision");
		expect(
			(await authorTemplate(db, "custom-4", templateDefinition(2, true), 3)).ok,
		).toBe(true);
		await publishWorkspaceAppTemplate(db, publication(params, 2));
		await publishWorkspaceAppTemplate(db, params);
		history = await db
			.select()
			.from(osBlueprintRevisions)
			.orderBy(osBlueprintRevisions.revision);
		expect(history).toHaveLength(4);
		expect(await currentTemplate(db)).toBe("custom-4");
	});
	it("does not regress publication when an older bundle is first encountered after a newer historical bundle", async () => {
		const { db, params, osBlueprintRevisions } = await fixture();
		await installWorkspaceApp(db, params);
		await publishWorkspaceAppTemplate(db, publication(params, 3));
		expect(
			(
				await authorTemplate(
					db,
					"custom-current",
					templateDefinition(1, true),
					2,
				)
			).ok,
		).toBe(true);
		await publishWorkspaceAppTemplate(db, publication(params, 2));
		const history = await db
			.select()
			.from(osBlueprintRevisions)
			.orderBy(osBlueprintRevisions.revision);
		expect(history.find((row) => row.id === "bundled-2")?.revision).toBe(4);
		expect(await currentTemplate(db)).toBe("custom-current");
		const v3 = templateDefinition(3, true);
		expect(
			await authorTemplate(db, "custom-after-hidden-history", v3, 3),
		).toMatchObject({ ok: true, revision: { revision: 5 } });
		expect(await authorTemplate(db, "stale-custom", v3, 3)).toEqual({
			ok: false,
			reason: "revision_conflict",
		});
		expect(await currentTemplate(db)).toBe("custom-after-hidden-history");
	});
	it("links an output editor only from the current revision of an active gadget in the expected slot", async () => {
		const { db, params, osGadgets, osWorkspaceResources } = await fixture();
		await installWorkspaceApp(db, params);
		const link = {
			organizationId: "org",
			workspaceId: "workspace",
			resourceId: "resource",
			outputId: "output",
			expectedSlot: "document",
			expectedGadgetRevisionId: "next-revision",
			gadgetId: "app",
			kind: "document",
			now: new Date().toISOString(),
		};
		expect(
			(
				await createOsGadgetRevision(db, {
					id: "next-revision",
					organizationId: "org",
					gadgetId: "app",
					manifest: "{}",
					createdByKind: "user",
					createdById: "user",
					expectedRevision: 1,
				})
			).ok,
		).toBe(true);
		expect(
			await linkWorkspaceOutputEditor(db, {
				...link,
				expectedGadgetRevisionId: "revision",
			}),
		).toBeUndefined();
		expect(
			await linkWorkspaceOutputEditor(db, { ...link, expectedSlot: "renamed" }),
		).toBeUndefined();
		expect((await db.select().from(osWorkspaceResources))[0]?.metadata).toBe(
			"{}",
		);
		expect(await linkWorkspaceOutputEditor(db, link)).toEqual({
			id: "resource",
		});
		await db
			.update(osGadgets)
			.set({ status: "archived" })
			.where(eq(osGadgets.id, "app"));
		expect(await linkWorkspaceOutputEditor(db, link)).toBeUndefined();
	});
	it("installs the template, code and capability atomically, retries by stable identity, and finds the editor only in its tenant and slot", async () => {
		const {
			db,
			params,
			osBlueprintRevisions,
			osGadgets,
			osGadgetCode,
			osWorkspaceResources,
		} = await fixture();
		params.revision.manifest = JSON.stringify({
			entry: "tedix:runtime/v1",
			config: { triggers: [], settings: { slot: "document" } },
		});
		await installWorkspaceApp(db, params);
		await installWorkspaceApp(db, params);
		expect(await db.select().from(osGadgets)).toMatchObject([
			{ hasRuntimeTriggers: true },
		]);
		expect(await db.select().from(osGadgetCode)).toHaveLength(1);
		expect(await db.select().from(osBlueprintRevisions)).toHaveLength(1);
		expect(await db.select().from(osWorkspaceResources)).toHaveLength(1);
		const scope = {
			organizationId: "org",
			workspaceId: "workspace",
			blueprintId: "blueprint",
			slot: "document",
		};
		expect(await findWorkspaceOutputEditor(db, scope)).toMatchObject({
			id: "app",
		});
		expect(
			await findWorkspaceOutputEditor(db, {
				...scope,
				organizationId: "other-org",
			}),
		).toBeUndefined();
		expect(
			await findWorkspaceOutputEditor(db, { ...scope, slot: "other" }),
		).toBeUndefined();
	});
	it("adds only a pointer when another output gets the same editor", async () => {
		const { db, params, osGadgetCode, osGadgetCodeBlobs } = await fixture();
		await installWorkspaceApp(db, params);
		await installWorkspaceApp(db, {
			...params,
			gadget: {
				...params.gadget,
				id: "app-2",
				name: "Second editor",
				currentRevisionId: "app-2-revision",
			},
			revision: { ...params.revision, id: "app-2-revision", gadgetId: "app-2" },
			code: { ...params.code, revisionId: "app-2-revision", gadgetId: "app-2" },
			resource: undefined,
		});
		const code = await db.select().from(osGadgetCode);
		expect(code).toHaveLength(2);
		expect(code.every((row) => row.files === "")).toBe(true);
		expect(new Set(code.map((row) => row.filesSha256)).size).toBe(1);
		expect(await db.select().from(osGadgetCodeBlobs)).toMatchObject([
			{
				organizationId: "org",
				sha256: code[0]!.filesSha256,
				files: params.code.files,
			},
		]);
	});
	it("rolls back every app and template row when the output slot conflicts", async () => {
		const {
			db,
			params,
			osBlueprints,
			osGadgets,
			osGadgetCode,
			osGadgetCodeBlobs,
			osWorkspaceResources,
		} = await fixture();
		await db.insert(osWorkspaceResources).values({
			...params.resource!,
			id: "other",
			providerResourceId: "other-output",
		});
		await expect(installWorkspaceApp(db, params)).rejects.toThrow();
		expect(await db.select().from(osGadgets)).toHaveLength(0);
		expect(await db.select().from(osGadgetCode)).toHaveLength(0);
		expect(await db.select().from(osGadgetCodeBlobs)).toHaveLength(0);
		expect(await db.select().from(osBlueprints)).toHaveLength(0);
	});
});
