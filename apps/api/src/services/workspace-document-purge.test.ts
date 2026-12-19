import { DatabaseSync } from "node:sqlite";
import { workspaceFileKey } from "@tedix/api-contract/schemas/workspace-files";
import { expect, it, vi, onTestFinished } from "vite-plus/test";
import { createDbQueryClient } from "@tedix/db/query-client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	deletionInventorySources,
	workspaceDeletionReceipts,
} from "@tedix/db/schema/deletion-inventory";
import {
	osWorkspaces,
	osWorkspaceResources,
	osWorkspaceProjects,
} from "@tedix/db/schema/os-workspaces";
import { osCollaborationProposals } from "@tedix/db/schema/os-collaboration-proposals";
import { osGadgets } from "@tedix/db/schema/os-gadgets";
import {
	osOutputs,
	osOutputRevisions,
} from "@tedix/db/tenant-store/outputs-schema";
import {
	osWorkspaceCollaborators,
	osWorkspaceAccessEdges,
	osWorkspaceShareLinks,
	osWorkspaceShareKeys,
} from "@tedix/db/schema/os-collaborators";
import { osShareLinks } from "@tedix/db/schema/os-shares";
import { providerInstallations } from "@tedix/db/schema/provider-installations";
import { projects } from "@tedix/db/schema/projects";
import { auditEvents } from "@tedix/db/schema/audit-events";
import { userConfigs } from "@tedix/db/schema/user-configs";
import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { env as workerEnv } from "../../test/stubs/cloudflare-workers";
import { createWorkspaceDocumentOwner } from "./workspace-document-owner";
import { createOsOutput } from "./workspace-output-storage-writes";
import { deleteWorkspaceWithDocuments } from "./workspace-document-delete";
import { deleteOrganizationWorkspaceDocuments } from "./deletion-inventory";
import { purgeArchivedOsItems } from "./os-archived-purge";
import { userContext } from "../rpc/routers/__tests__/os-workspaces-env";
import { createRouterClient } from "@orpc/server";
import { osWorkspacesContractRouter } from "../rpc/routers/os-workspaces";
import { outputAssetKey } from "./os-output-assets";

function fixture() {
	const sql = new DatabaseSync(":memory:");
	sql.exec(
		"CREATE TABLE organizations(id TEXT PRIMARY KEY, name TEXT); INSERT INTO organizations VALUES ('org-1', 'First'), ('org-2', 'Second');",
	);
	sql.exec(
		schemaDdl(
			osWorkspaces,
			osOutputs,
			osOutputRevisions,
			osWorkspaceResources,
			osCollaborationProposals,
			osWorkspaceCollaborators,
			osWorkspaceAccessEdges,
			osWorkspaceShareLinks,
			osWorkspaceShareKeys,
			osShareLinks,
			providerInstallations,
			projects,
			osWorkspaceProjects,
			osGadgets,
			auditEvents,
			userConfigs,
			deletionInventorySources,
			workspaceDeletionReceipts,
		),
	);
	const binding = createD1Facade(sql);
	const db = createDbQueryClient(binding);
	const store = workspaceOutputFixture(sql, { uninitialized: true });
	const fileObjects = new Set<string>();
	const fileBucket = {
		async list({ prefix }: { prefix: string }) {
			return {
				objects: [...fileObjects]
					.filter((key) => key.startsWith(prefix))
					.map((key) => ({ key })),
				truncated: false,
			};
		},
		async delete(keys: string[]) {
			for (const key of keys) fileObjects.delete(key);
		},
	};
	const context = userContext({
		env: { DB: binding, SKILL_ARTIFACTS: fileBucket } as CloudflareEnv,
		organizationId: "org-1",
	});
	const client = createRouterClient(osWorkspacesContractRouter, { context });
	onTestFinished(() => sql.close());
	async function seed(
		id: string,
		organizationId = "org-1",
		ownerUserId = "user-1",
	) {
		const workspace = await createWorkspaceDocumentOwner(db, {
			id,
			organizationId,
			name: id,
			status: "archived",
			visibility: "private",
			ownerUserId,
			createdByKind: "user",
			createdById: "user-1",
		});
		const scope = { organizationId, workspaceId: id };
		await createOsOutput(
			db,
			scope,
			{
				...scope,
				id: `doc-${id}`,
				kind: "document",
				title: id,
				currentRevisionId: `rev-${id}`,
				createdByKind: "user",
				createdById: "user-1",
			},
			{
				id: `rev-${id}`,
				organizationId,
				outputId: `doc-${id}`,
				revision: 1,
				content: "",
				bodyR2Key: "body",
				contentSha256: "abc",
				contentBytes: 1,
				createdByKind: "user",
				createdById: "user-1",
			},
		);
		await store.tenant.insert(osWorkspaceResources).values({
			id: `resource-${id}`,
			...scope,
			providerId: "example",
			connectionScope: "tenant",
			resourceType: "document",
			providerResourceId: id,
			name: id,
			createdByKind: "user",
			createdById: "user-1",
		});
		return workspace;
	}
	async function expectDocuments(...workspaceIds: string[]) {
		for (const [table, prefix] of [
			["os_outputs", "doc"],
			["os_output_revisions", "rev"],
			["os_workspace_resources", "resource"],
		]) {
			const rows = store.objectSql
				.prepare(`SELECT id FROM ${table} ORDER BY id`)
				.all();
			expect(
				rows.map((row) => row.id),
				table,
			).toEqual(workspaceIds.map((id) => `${prefix}-${id}`).sort());
		}
		const index = await db.select().from(workspaceOutputIndex);
		expect(index.map((row) => row.workspaceId).sort()).toEqual(
			workspaceIds.sort(),
		);
	}
	async function seedR2(workspaceId: string, organizationId = "org-1") {
		const outputId = `doc-${workspaceId}`;
		const imageBucket = workerEnv.R2_BUCKET;
		const imageKey = outputAssetKey(
			{ organizationId, outputId },
			"a".repeat(64),
		);
		const fileKey = workspaceFileKey(organizationId, workspaceId, "upload");
		await imageBucket.put(imageKey, new Uint8Array([1]).buffer);
		onTestFinished(() => imageBucket.delete([imageKey]));
		fileObjects.add(fileKey);
		return async (present: boolean) => {
			expect(Boolean(await imageBucket.head(imageKey)), imageKey).toBe(present);
			expect(fileObjects.has(fileKey), fileKey).toBe(present);
		};
	}
	return {
		...store,
		db,
		seed,
		seedR2,
		expectDocuments,
		context,
		client,
		fileBucket,
		fileObjects,
	};
}

const workspaceId = "00000000-0000-4000-8000-000000000001";

async function workspaceFixture() {
	const f = fixture();
	await f.seed(workspaceId);
	const expectAssets = await f.seedR2(workspaceId);
	const remove = () => f.client.workspaces.delete({ workspaceId });
	return { ...f, expectAssets, remove };
}

it("permanent delete clears only the owning workspace's rows and R2 objects", async () => {
	const f = await workspaceFixture();
	await f.seed("keep");
	await f.seed("foreign", "org-2");
	const expectNeighbor = await f.seedR2(`${workspaceId}-other`);
	const expectForeign = await f.seedR2(workspaceId, "org-2");
	await expect(f.remove()).resolves.toEqual({ deleted: true });
	await f.expectAssets(false);
	await expectNeighbor(true);
	await expectForeign(true);
	await f.expectDocuments("foreign", "keep");
});

it.each(["images", "files"] as const)(
	"permanent delete rejects and keeps the workspace index when R2 rejects deleting %s",
	async (failed) => {
		const f = await workspaceFixture();
		const expectNeighbor = await f.seedR2(`${workspaceId}-other`);
		const expectForeign = await f.seedR2(workspaceId, "org-2");
		const bucket = failed === "images" ? workerEnv.R2_BUCKET : f.fileBucket;
		const remove = vi
			.spyOn(bucket, "delete")
			.mockRejectedValueOnce(new Error("R2 unavailable"));
		onTestFinished(() => remove.mockRestore());
		await expect(f.remove()).rejects.toThrow();
		expect(await f.db.select().from(osWorkspaces)).toHaveLength(1);
		expect(await f.db.select().from(workspaceOutputIndex)).toHaveLength(1);
		expect(
			f.fileObjects.has(workspaceFileKey("org-1", workspaceId, "upload")),
		).toBe(true);
		await expect(f.remove()).resolves.toEqual({ deleted: true });
		await f.expectDocuments();
		await f.expectAssets(false);
		await expectNeighbor(true);
		await expectForeign(true);
	},
);

it("keeps the directory and index on object failure, and retries index cleanup after a committed purge", async () => {
	const f = fixture();
	const workspace = await f.seed("retry");
	const remove = () =>
		deleteWorkspaceWithDocuments(
			f.db,
			workspace,
			f.context.env.SKILL_ARTIFACTS,
		);
	vi.spyOn(f.runtime, "outputQuery").mockRejectedValueOnce(
		new Error("object unavailable"),
	);
	await expect(remove()).rejects.toThrow("object unavailable");
	await f.expectDocuments("retry");
	const batch = vi
		.spyOn(f.db, "batch")
		.mockRejectedValueOnce(new Error("index unavailable"));
	await expect(remove()).rejects.toThrow("index unavailable");
	expect(f.objectSql.prepare("SELECT id FROM os_outputs").all()).toEqual([]);
	expect(await f.db.select().from(osWorkspaces)).toHaveLength(1);
	expect(await f.db.select().from(workspaceOutputIndex)).toHaveLength(1);
	batch.mockRestore();
	expect(await remove()).toBe(true);
	expect(await remove()).toBe(false);
	expect(await f.db.select().from(workspaceOutputIndex)).toHaveLength(0);
});

it("archiving keeps private documents and resources; preview keeps them; archived purge deletes them", async () => {
	const f = await workspaceFixture();
	await f.client.workspaces.restore({ workspaceId });
	await f.client.workspaces.archive({ workspaceId });
	const purge = (dryRun: boolean) =>
		purgeArchivedOsItems(
			f.context,
			{ kinds: ["workspaces"], dryRun },
			{ workspacePreferenceNamespace: "test", now: () => 0 },
		);
	const preview = await purge(true);
	expect(preview.workspaces).toMatchObject({ eligible: 1, deleted: 0 });
	await f.expectDocuments(workspaceId);
	await f.expectAssets(true);
	const result = await purge(false);
	expect(result.workspaces).toMatchObject({
		deleted: 1,
		skipped: 0,
		remaining: 0,
	});
	await f.expectAssets(false);
	await f.expectDocuments();
});

it("organization deletion retries serially across private owners and leaves other organizations intact", async () => {
	const f = fixture();
	await f.seed("a");
	await f.seed("b", "org-1", "other-owner");
	await f.seed("foreign", "org-2");
	const original = f.runtime.outputQuery.bind(f.runtime);
	const completed = new Set<string>();
	let active = 0;
	let fail = true;
	vi.spyOn(f.runtime, "outputQuery").mockImplementation(
		async (scope, query) => {
			if (query.op !== "purge") return original(scope, query);
			expect(active++).toBe(0);
			try {
				expect(completed.has(scope.workspaceId)).toBe(false);
				if (scope.workspaceId === "b" && fail) {
					fail = false;
					throw new Error("object unavailable");
				}
				const result = await original(scope, query);
				completed.add(scope.workspaceId);
				return result;
			} finally {
				active--;
			}
		},
	);
	await expect(
		deleteOrganizationWorkspaceDocuments(f.context.env, "org-1"),
	).rejects.toThrow("object unavailable");
	await f.expectDocuments("b", "foreign");
	const [firstReceipt] = await f.db.select().from(workspaceDeletionReceipts);
	expect(firstReceipt?.workspaceId).toBe("a");
	await f.seed("new");
	await deleteOrganizationWorkspaceDocuments(f.context.env, "org-1");
	await f.expectDocuments("foreign");
});
