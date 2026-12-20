import { eq } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import type { DbQueryClient } from "@tedix/db/query-client";
import { coreTable } from "@tedix/db/core-store/client";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import { createWorkspaceDocumentOwner } from "./workspace-document-owner";
import { workspacePlacementId } from "./workspace-document-placement";
import { deleteWorkspaceWithDocuments } from "./workspace-document-delete";
import { createOsOutput } from "./workspace-output-storage-writes";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";

vi.mock("./workspace-document-transfer", () => ({
	transferWorkspaceDocument: async (
		db: DbQueryClient,
		_organizationId: string,
		transfer: { outputId: string; targetWorkspaceId: string },
	) => {
		const index = coreTable(db, workspaceOutputIndex);
		await db
			.update(index)
			.set({ workspaceId: transfer.targetWorkspaceId })
			.where(eq(index.outputId, transfer.outputId));
	},
}));

async function fixture() {
	const { db } = await createWorkspaceTestCore("org-test");
	const store = workspaceOutputFixture(db, { uninitialized: true });
	return { db, ...store };
}
const row = {
	id: "new",
	organizationId: "org-test",
	name: "New",
	visibility: "private" as const,
	ownerUserId: "owner",
	createdByKind: "user" as const,
	createdById: "owner",
};
async function firstWrite(
	db: DbQueryClient,
	workspaceId: string,
	id = "first",
) {
	const scope = { organizationId: row.organizationId, workspaceId };
	return createOsOutput(
		db,
		scope,
		{
			...scope,
			id,
			kind: "document",
			title: "First",
			currentRevisionId: `rev-${id}`,
			createdByKind: "user",
			createdById: "owner",
		},
		{
			id: `rev-${id}`,
			outputId: id,
			organizationId: scope.organizationId,
			revision: 1,
			content: "",
			bodyR2Key: "body",
			contentSha256: "abc",
			contentBytes: 0,
			createdByKind: "user",
			createdById: "owner",
		},
	);
}

it("recovers the first write from a directory row and refuses a missing directory", async () => {
	const f = await fixture();
	await expect(firstWrite(f.db, row.id)).rejects.toThrow(
		"directory is missing",
	);
	await f.db.insert(coreTable(f.db, osWorkspaces)).values(row);
	expect((await firstWrite(f.db, row.id)).output.workspaceId).toBe(row.id);
});

it("permanently removes an object workspace and its documents instead of creating a retained workspace", async () => {
	const f = await fixture();
	const source = await createWorkspaceDocumentOwner(f.db, row);
	await firstWrite(f.db, source.id, "retained");
	const workspaceFiles = {
		list: async () => ({ objects: [], truncated: false }),
	} as unknown as R2Bucket;
	await deleteWorkspaceWithDocuments(f.db, source, workspaceFiles);
	const retainedId = await workspacePlacementId(
		row.organizationId,
		`delete:${row.id}`,
	);
	expect(
		await getOsWorkspace(f.db, {
			organizationId: row.organizationId,
			workspaceId: retainedId,
		}),
	).toBeUndefined();
	expect(
		f.objectSql.prepare("SELECT count(*) AS n FROM os_outputs").get(),
	).toEqual({ n: 0 });
	expect(
		f.objectSql.prepare("SELECT count(*) AS n FROM os_output_revisions").get(),
	).toEqual({ n: 0 });
	expect(
		await f.db.select().from(coreTable(f.db, workspaceOutputIndex)),
	).toHaveLength(0);
});
