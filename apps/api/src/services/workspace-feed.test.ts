import { env } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { coreTable } from "@tedix/db/core-store/client";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { workspaceOutputIndex } from "@tedix/db/schema/workspace-feed";
import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import { publishWorkspaceChange } from "./workspace-feed";

it.each(["uninitialized", "no runtime", "initialized"])(
	"publishing keeps every indexed revision for a %s workspace",
	async (mode) => {
		const { db } = await createWorkspaceTestCore("org-test");
		const store = workspaceOutputFixture(db, { uninitialized: true });
		const scope = { organizationId: "org-test", workspaceId: "workspace" };
		await db.insert(coreTable(db, osWorkspaces)).values({
			id: scope.workspaceId,
			organizationId: scope.organizationId,
			name: "Example",
			createdByKind: "user",
			createdById: "owner",
		});
		if (mode === "initialized")
			await store.runtime.outputQuery(scope, { op: "initialize" });
		if (mode === "no runtime")
			delete (env as unknown as { WORKSPACE_RUNTIME?: unknown })
				.WORKSPACE_RUNTIME;
		const now = "2026-11-01T00:00:00.000Z";
		const rows = [
			["doc", 1, 0],
			["doc", 2, 1],
			["other", 1, 1],
		].map(([id, revision, current]) => ({
			...scope,
			id: `${id}:${revision}`,
			outputId: String(id),
			revision: Number(revision),
			revisionId: `${id}-rev-${revision}`,
			isCurrent: Number(current),
			outputKind: "document" as const,
			title: String(id),
			status: "active" as const,
			outputCreatedByKind: "user" as const,
			outputCreatedById: "owner",
			outputCreatedAt: now,
			revisionCreatedByKind: "user" as const,
			revisionCreatedById: "owner",
			revisionCreatedAt: now,
			updatedAt: now,
		}));
		const index = coreTable(db, workspaceOutputIndex);
		await db.insert(index).values(rows);
		await publishWorkspaceChange(
			{ db },
			{
				...scope,
				kind: "output",
				id: "doc",
				revision: 3,
				actor: { kind: "user", id: "owner" },
				changeRecordId: "doc-rev-3",
				at: now,
				summary: { title: "Updated", outputKind: "document", status: "active" },
			},
		);
		const after = await db.select().from(index);
		expect(after).toHaveLength(4);
		for (const prior of rows)
			expect(after).toContainEqual(
				expect.objectContaining({
					id: prior.id,
					outputId: prior.outputId,
					revisionId: prior.revisionId,
				}),
			);
		expect(after.find((row) => row.revisionId === "doc-rev-3")).toMatchObject({
			isCurrent: 1,
			title: "Updated",
		});
	},
);
