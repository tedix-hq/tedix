import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDurableSqliteFixture } from "../../test/durable-sqlite-fixture";
import { tableDdl } from "../../test/schema-ddl";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	createOsWorkspaceResource,
	findOsWorkspaceTenantResource,
	getOsWorkspaceResource,
	listWorkspaceResourceSummaries,
	rebindOsWorkspaceResource,
	removeOsWorkspaceResource,
	renameOsWorkspaceResource,
	restoreOsWorkspaceResource,
	updateOsWorkspaceResourceMetadata,
} from "../durable-sqlite/workspace-resources";
import { createTenantStoreDb } from "../durable-sqlite/tenant-store";
import {
	getOsWorkspaceResourceCopy,
	listOsWorkspaceIdsLinkingSkill,
	listOsWorkspaceResources,
	listOsWorkspaceUserProviderIdsInSlots,
} from "./resources";
import {
	osWorkspaceResources,
	osWorkspaces,
	workspaceOutputIndex,
} from "../../schema-pg/tables/workspaces";
import { tenantOsWorkspaceResources } from "../../tenant-store/outputs-schema";

const scope = { organizationId: "org-1", workspaceId: "ws-1" };
const otherTenant = { ...scope, organizationId: "org-2" };
const otherWorkspace = { ...scope, workspaceId: "ws-2" };
const creator = { createdByKind: "user", createdById: "u-1" } as const;
const createdAt = "2026-08-20T00:00:00.000Z";
const RESOURCE = {
	...scope,
	...creator,
	id: "resource-1",
	providerId: "github",
	connectionScope: "tenant" as const,
	requiredScopes: '["contents:read"]',
	resourceType: "repository",
	providerResourceId: "example/product",
	name: "Product repository",
	createdAt,
	updatedAt: createdAt,
};

/** The workspace's own store, where every resource write runs. */
async function seedStore() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	// The rule against linking one provider object twice is an expression index.
	sqlite.exec(
		tableDdl(tenantOsWorkspaceResources, { expressionIndexes: true }).join(";"),
	);
	const db = createTenantStoreDb(createDurableSqliteFixture(sqlite));
	const resource = await createOsWorkspaceResource(db, RESOURCE);
	return { db, resource, identity: { ...scope, resourceId: resource.id } };
}

/** The shared copy that list screens read. */
async function seed() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'One', 'one'), ('org-2', 'Two', 'two')",
	);
	await db.insert(osWorkspaces).values([
		{
			...creator,
			organizationId: scope.organizationId,
			id: scope.workspaceId,
			name: "Launch",
		},
		{
			...creator,
			organizationId: scope.organizationId,
			id: otherWorkspace.workspaceId,
			name: "Other",
		},
	]);
	const add = (row: typeof osWorkspaceResources.$inferInsert) =>
		db.insert(osWorkspaceResources).values(row);
	await add(RESOURCE);
	const identity = { ...scope, resourceId: RESOURCE.id };
	return { db, add, resource: RESOURCE, identity };
}

describe("OS Workspace resources", () => {
	it("enforces unique slots on create and update, preserves omitted slots and clears explicit null", async () => {
		const { db, resource, identity } = await seedStore();
		const slotted = await createOsWorkspaceResource(db, {
			...resource,
			id: "slotted",
			providerResourceId: "other/repo",
			slot: "opportunities",
		});
		await expect(
			createOsWorkspaceResource(db, {
				...slotted,
				id: "duplicate",
				providerResourceId: "third/repo",
			}),
		).rejects.toThrow();
		const params = {
			...identity,
			expectedUpdatedAt: resource.updatedAt,
			now: "2026-10-25T20:00:00.000Z",
			slot: "opportunities",
		};
		await expect(renameOsWorkspaceResource(db, params)).rejects.toThrow();
		expect(
			await renameOsWorkspaceResource(db, { ...params, ...otherTenant }),
		).toBeUndefined();
		expect(
			await renameOsWorkspaceResource(db, { ...params, ...otherWorkspace }),
		).toBeUndefined();
		expect(
			await renameOsWorkspaceResource(db, {
				...params,
				expectedUpdatedAt: "stale",
			}),
		).toBeUndefined();
		const cleared = await renameOsWorkspaceResource(db, {
			...params,
			resourceId: slotted.id,
			slot: null,
		});
		expect(cleared?.slot).toBeNull();
		const assigned = await renameOsWorkspaceResource(db, params);
		expect(assigned).toMatchObject({
			slot: "opportunities",
			name: resource.name,
		});
		const renamed = await renameOsWorkspaceResource(db, {
			...identity,
			name: "New name",
			expectedUpdatedAt: params.now,
			now: "2026-10-25T21:00:00.000Z",
		});
		expect(renamed).toMatchObject({ slot: "opportunities", name: "New name" });
		await createOsWorkspaceResource(db, {
			...slotted,
			...otherWorkspace,
			id: "other-workspace",
		});
	});

	it("updates metadata only within the tenant and Workspace at the observed revision", async () => {
		const { db, resource, identity } = await seedStore();
		const params = {
			...identity,
			expectedUpdatedAt: resource.updatedAt,
			now: "2026-10-17T10:00:00.000Z",
			metadata: '{"runsAt":{"timeZone":"Europe/Berlin","times":["08:30"]}}',
		};
		expect(
			await updateOsWorkspaceResourceMetadata(db, {
				...params,
				...otherTenant,
			}),
		).toBeUndefined();
		expect(
			await updateOsWorkspaceResourceMetadata(db, {
				...params,
				...otherWorkspace,
			}),
		).toBeUndefined();
		const updated = await updateOsWorkspaceResourceMetadata(db, params);
		expect(updated).toMatchObject({
			metadata: params.metadata,
			updatedAt: params.now,
		});
		expect(await updateOsWorkspaceResourceMetadata(db, params)).toBeUndefined();
	});

	it("scopes reads and finds an exact slot before applying the list limit", async () => {
		const { db, add, resource, identity } = await seed();
		expect(
			await getOsWorkspaceResourceCopy(db, { ...identity, ...otherTenant }),
		).toBeUndefined();
		expect(await listOsWorkspaceResources(db, otherTenant)).toEqual([]);
		expect(await listOsWorkspaceResources(db, otherWorkspace)).toEqual([]);
		await add({
			...resource,
			id: "planning-resource",
			name: "Team planning",
			providerResourceId: "example/planning",
			slot: "planning",
		});
		const page = { ...scope, limit: 1 };
		expect(await listOsWorkspaceResources(db, page)).toMatchObject([
			{ id: resource.id },
		]);
		expect(
			await listOsWorkspaceResources(db, { ...page, slots: ["planning"] }),
		).toMatchObject([{ id: "planning-resource" }]);
	});

	it("isolates provider objects by account and rejects a colliding tenant rebind", async () => {
		const { db, resource } = await seedStore();
		await expect(
			createOsWorkspaceResource(db, { ...resource, id: "tenant-duplicate" }),
		).rejects.toThrow();
		const personal = {
			...resource,
			id: "personal-a",
			connectionScope: "user" as const,
			personalOwnerUserId: "owner",
			connectionInstanceId: "account-a",
		};
		await createOsWorkspaceResource(db, personal);
		await createOsWorkspaceResource(db, {
			...personal,
			id: "personal-b",
			connectionInstanceId: "account-b",
		});
		await expect(
			createOsWorkspaceResource(db, { ...personal, id: "personal-duplicate" }),
		).rejects.toThrow();
		const identity = { ...scope, resourceId: personal.id };
		await expect(
			rebindOsWorkspaceResource(db, {
				...identity,
				connectionScope: "tenant",
				expectedUpdatedAt: personal.updatedAt,
				now: "2026-08-20T02:00:00.000Z",
			}),
		).rejects.toThrow();
		expect(await getOsWorkspaceResource(db, identity)).toMatchObject({
			connectionInstanceId: "account-a",
		});
	});

	it("rebinds only an active exact resource with a matching revision", async () => {
		const { db, resource, identity } = await seedStore();
		const requiredScopes = '["drive.readonly"]';
		const params = {
			...identity,
			expectedUpdatedAt: resource.updatedAt,
			now: "2026-08-20T01:00:00.000Z",
		};
		const personalBinding = {
			...params,
			connectionScope: "user" as const,
			personalOwnerUserId: "owner",
			connectionInstanceId: "account-a",
			requiredScopes,
		};
		expect(
			await rebindOsWorkspaceResource(db, {
				...personalBinding,
				...otherTenant,
			}),
		).toBeUndefined();
		expect(await rebindOsWorkspaceResource(db, personalBinding)).toMatchObject({
			providerResourceId: resource.providerResourceId,
			connectionScope: "user",
			connectionInstanceId: "account-a",
			requiredScopes,
		});
		expect(
			await rebindOsWorkspaceResource(db, {
				...params,
				connectionScope: "tenant",
			}),
		).toBeUndefined();
		const reboundAt = "2026-08-20T02:00:00.000Z";
		expect(
			await rebindOsWorkspaceResource(db, {
				...params,
				connectionScope: "tenant",
				expectedUpdatedAt: params.now,
				now: reboundAt,
			}),
		).toMatchObject({
			connectionScope: "tenant",
			personalOwnerUserId: null,
			connectionInstanceId: null,
			requiredScopes,
		});
		const removedAt = "2026-08-20T03:00:00.000Z";
		await removeOsWorkspaceResource(db, {
			...identity,
			expectedUpdatedAt: reboundAt,
			now: removedAt,
		});
		expect(
			await rebindOsWorkspaceResource(db, {
				...personalBinding,
				expectedUpdatedAt: removedAt,
				now: "2026-08-20T04:00:00.000Z",
			}),
		).toBeUndefined();
	});

	it("removes and restores a tenant resource without losing its provider identity", async () => {
		const { db, resource, identity } = await seedStore();
		const find = {
			...scope,
			providerId: resource.providerId,
			resourceType: resource.resourceType,
			providerResourceId: resource.providerResourceId,
		};
		expect(
			await findOsWorkspaceTenantResource(db, { ...find, ...otherTenant }),
		).toBeUndefined();
		const removedAt = "2026-08-20T01:00:00.000Z";
		expect(
			await restoreOsWorkspaceResource(db, { ...identity, now: removedAt }),
		).toBeUndefined();
		const removal = {
			...identity,
			expectedUpdatedAt: resource.updatedAt,
			now: removedAt,
		};
		expect(
			await removeOsWorkspaceResource(db, {
				...removal,
				expectedUpdatedAt: "stale",
			}),
		).toBeUndefined();
		await removeOsWorkspaceResource(db, removal);
		expect(listWorkspaceResourceSummaries(db, scope)).toEqual([]);
		expect(await findOsWorkspaceTenantResource(db, find)).toMatchObject({
			id: resource.id,
			status: "removed",
			removedAt,
		});
		expect(
			await restoreOsWorkspaceResource(db, {
				...identity,
				now: "2026-08-20T02:00:00.000Z",
			}),
		).toMatchObject({
			status: "active",
			removedAt: null,
			id: resource.id,
			name: resource.name,
		});
	});

	it("hides Tedix file and output references whose Output is archived or gone, on request", async () => {
		const { db, add, resource } = await seed();
		// Each file's current status comes from the workspace feed's index.
		const output = (id: string, status: "active" | "archived") =>
			db.insert(workspaceOutputIndex).values({
				id: `${id}:1`,
				...scope,
				outputId: id,
				revision: 1,
				revisionId: `${id}-r1`,
				isCurrent: 1,
				outputKind: "document",
				title: id,
				status,
				outputCreatedByKind: "user",
				outputCreatedById: "u-1",
				outputCreatedAt: createdAt,
				revisionCreatedByKind: "user",
				revisionCreatedById: "u-1",
				revisionCreatedAt: createdAt,
				updatedAt: createdAt,
			});
		await output("file-archived", "archived");
		await output("file-active", "active");
		await output("output-archived", "archived");
		await output("output-active", "active");
		const tedix = (id: string, resourceType: "file" | "output") =>
			add({
				...resource,
				id,
				providerId: "tedix",
				requiredScopes: "[]",
				resourceType,
				providerResourceId: id,
				name: id,
			});
		for (const id of ["file-archived", "file-active", "file-without-document"])
			await tedix(id, "file");
		for (const id of ["output-archived", "output-active", "output-gone"])
			await tedix(id, "output");
		const visible = await listOsWorkspaceResources(db, {
			...scope,
			status: "active",
			hideInactiveOutputs: true,
		});
		expect(visible.map((row) => row.id).sort()).toEqual([
			"file-active",
			"file-without-document",
			"output-active",
			"resource-1",
		]);
		expect(
			await listOsWorkspaceResources(db, { ...scope, status: "active" }),
		).toHaveLength(7);
	});

	it("lists the workspaces an active skill link points at", async () => {
		const { db, add, resource } = await seed();
		const link = {
			...resource,
			providerId: "tedix",
			requiredScopes: "[]",
			resourceType: "skill",
			name: "Inbox cards",
		};
		await add({
			...link,
			id: "link-1",
			providerResourceId: "skill-1",
		});
		await add({
			...link,
			id: "link-removed",
			providerResourceId: "skill-2",
			status: "removed",
		});
		const linked = (skillId: string, organizationId = "org-1") =>
			listOsWorkspaceIdsLinkingSkill(db, { organizationId, skillId });
		expect(await linked("skill-1")).toEqual(["ws-1"]);
		expect(await linked("skill-2")).toEqual([]);
		expect(await linked("skill-1", "org-2")).toEqual([]);
	});

	it("finds user-scoped slot providers past the first 200 resources", async () => {
		const { db, add, resource } = await seed();
		for (let index = 0; index < 200; index += 1) {
			await add({
				...resource,
				id: `filler-${index}`,
				providerResourceId: `example/filler-${index}`,
				name: `A filler ${String(index).padStart(3, "0")}`,
			});
		}
		const user = { ...resource, connectionScope: "user" as const };
		await add({
			...user,
			id: "granted",
			providerId: "gmail",
			providerResourceId: "inbox",
			name: "Z inbox",
			slot: "mail",
		});
		await add({
			...user,
			id: "removed",
			providerId: "notion",
			providerResourceId: "page",
			slot: "notes",
			status: "removed",
		});
		await add({
			...resource,
			id: "tenant",
			providerId: "slack",
			providerResourceId: "channel",
			slot: "chat",
		});
		await add({
			...user,
			id: "ungranted",
			providerId: "linear",
			providerResourceId: "team",
			slot: "issues",
		});
		expect(
			await listOsWorkspaceUserProviderIdsInSlots(db, {
				...scope,
				slots: ["mail", "notes", "chat"],
			}),
		).toEqual(["gmail"]);
		expect(
			await listOsWorkspaceUserProviderIdsInSlots(db, {
				...otherWorkspace,
				slots: ["mail"],
			}),
		).toEqual([]);
	});
});
