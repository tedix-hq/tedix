import { DatabaseSync } from "node:sqlite";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { osGadgets } from "@tedix/db/schema/os-gadgets";
import {
	osWorkspaces,
	osWorkspaceResources,
} from "@tedix/db/schema/os-workspaces";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import { listWorkspaceResourceSummaries } from "@tedix/db/queries/durable-sqlite/workspace-resources";
import { executeOutputQuery } from "@tedix/db/queries/durable-sqlite/output-rpc";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { initializeWorkspaceDocumentOwner } from "./workspace-document-owner";
import * as storage from "./workspace-resource-storage";

const scope = { organizationId: "org-test", workspaceId: "workspace" };
const resource = {
	...scope,
	id: "resource",
	providerId: "example",
	connectionScope: "tenant" as const,
	requiredScopes: "[]",
	resourceType: "file",
	providerResourceId: "remote-file",
	name: "New file",
	createdByKind: "user" as const,
	createdById: "owner",
	createdAt: "2026-11-01",
	updatedAt: "2026-11-01",
};
const identity = { ...scope, resourceId: resource.id };
async function fixture(owned: boolean) {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			osGadgets,
			osWorkspaces,
			osOutputs,
			osOutputRevisions,
			osWorkspaceResources,
		),
	);
	const db = createDbQueryClient(createD1Facade(sqlite));
	await db.insert(osWorkspaces).values({
		id: scope.workspaceId,
		organizationId: scope.organizationId,
		name: "Files",
		createdByKind: "user",
		createdById: "owner",
	});
	const object = workspaceOutputFixture(sqlite, { uninitialized: true });
	if (owned)
		await initializeWorkspaceDocumentOwner({
			organizationId: scope.organizationId,
			id: scope.workspaceId,
		});
	return { ...object, db, sqlite };
}

it("does not write the list index when the object rejects the write", async () => {
	const f = await fixture(true);
	const query = f.runtime.outputQuery.bind(f.runtime);
	vi.spyOn(f.runtime, "outputQuery").mockImplementation(
		async (scope, input) => {
			if (input.op === "resources") throw new Error("object unavailable");
			return query(scope, input);
		},
	);
	await expect(
		storage.createOsWorkspaceResource(f.db, resource),
	).rejects.toThrow("object unavailable");
	expect(
		f.sqlite.prepare("SELECT count(*) n FROM os_workspace_resources").get()?.n,
	).toBe(0);
});
it("does not fall back to an index row missing from its owner", async () => {
	const f = await fixture(true);
	await f.db.insert(osWorkspaceResources).values(resource);
	expect(await storage.getOsWorkspaceResource(f.db, identity)).toBeUndefined();
	expect(
		await storage.findOsWorkspaceTenantResource(f.db, resource),
	).toBeUndefined();
});
it("rejects a resource from another workspace at the object boundary", async () => {
	const f = await fixture(true);
	await expect(
		executeOutputQuery(f.tenant, scope, {
			op: "resources",
			query: {
				operation: "create",
				params: { ...resource, workspaceId: "other" },
			},
		}),
	).rejects.toThrow("outside this workspace");
	expect(listWorkspaceResourceSummaries(f.tenant, scope)).toEqual([]);
});

it.each([
	{
		metadata: '{"label":"Saved output"}',
		preserved: { label: "Saved output" },
	},
	{ metadata: "not json", preserved: {} },
	{ metadata: "[]", preserved: {} },
	{ metadata: '["old"]', preserved: {} },
	{ metadata: '"old"', preserved: {} },
	{ metadata: "null", preserved: {} },
])(
	"preserves editor link guards and links with metadata $metadata",
	async ({ metadata, preserved }) => {
		const f = await fixture(true);
		const row = await storage.createOsWorkspaceResource(f.db, {
			...resource,
			providerId: "tedix",
			resourceType: "output",
			slot: "doc",
			metadata,
		});
		await f.db.insert(osGadgets).values({
			id: "editor",
			organizationId: scope.organizationId,
			workspaceId: scope.workspaceId,
			name: "Editor",
			currentRevisionId: "current",
			createdByKind: "user",
			createdById: "owner",
		});
		const params = {
			...identity,
			outputId: resource.providerResourceId,
			expectedSlot: "doc",
			expectedGadgetRevisionId: "stale",
			gadgetId: "editor",
			kind: "document",
			now: "2026-11-02",
		};
		expect(
			await storage.linkWorkspaceOutputEditor(f.db, params),
		).toBeUndefined();
		expect(await storage.getOsWorkspaceResource(f.db, identity)).toEqual(row);
		expect(
			await storage.linkWorkspaceOutputEditor(f.db, {
				...params,
				expectedGadgetRevisionId: "current",
				expectedSlot: "wrong",
			}),
		).toBeUndefined();
		expect(
			await storage.linkWorkspaceOutputEditor(f.db, {
				...params,
				expectedGadgetRevisionId: "current",
			}),
		).toEqual({ id: row.id });
		expect(
			(await storage.getOsWorkspaceResource(f.db, identity))?.metadata,
		).toBe(
			JSON.stringify({ ...preserved, gadgetId: "editor", kind: "document" }),
		);
		const shared = f.sqlite
			.prepare("SELECT metadata FROM os_workspace_resources")
			.get();
		const local = f.objectSql
			.prepare("SELECT metadata FROM os_workspace_resources")
			.get();
		expect(local).toEqual(shared);
	},
);
