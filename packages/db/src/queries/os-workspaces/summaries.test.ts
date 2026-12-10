import { expect, it } from "vite-plus/test";
import { coreTable } from "../../core-store/client";
import { organizations } from "../../schema/organizations";
import { osWorkspaces } from "../../schema/os-workspaces";
import { createMigratedStore } from "../../test/migrated-stores";
import {
	applyOsWorkspaceObjectUsage,
	applyOsWorkspaceSummary,
	getOsWorkspaceSummary,
	listOsWorkspaceSummaries,
	parseOsWorkspaceSummaryPayload,
} from "./summaries";

it.each(["d1", "postgres"] as const)(
	"keeps workspace reports tenant-scoped and rejects stale snapshots on %s",
	async (store) => {
		const { db, close } = await createMigratedStore(store);
		try {
			await db
				.insert(coreTable(db, organizations))
				.values(["org-1", "org-2"].map((id) => ({ id, name: id, slug: id })));
			const scope = { organizationId: "org-1", workspaceId: "workspace-1" };
			await db.insert(coreTable(db, osWorkspaces)).values({
				id: scope.workspaceId,
				organizationId: scope.organizationId,
				name: "Example",
				createdByKind: "user",
				createdById: "user-1",
			});
			const publishedAt = "2026-11-05T00:00:00.000Z";
			const snapshot = {
				...scope,
				revision: 10,
				usage: '{"conversationCount":0}',
				runStatus: '{"activeRunCount":0,"latestRun":null}',
				workLinks: "[]",
				publishedAt,
				appliedAt: publishedAt,
			};
			expect(await applyOsWorkspaceSummary(db, snapshot)).toMatchObject({
				revision: 10,
			});

			const report = {
				...scope,
				usage: { conversationCount: 2, messageCount: 4, runCount: 1 },
				runStatus: { activeRunCount: 1, latestRun: null },
				publishedAt,
			};
			expect(await applyOsWorkspaceObjectUsage(db, report)).toBe(true);
			expect(
				await applyOsWorkspaceSummary(db, { ...snapshot, revision: 9 }),
			).toBeUndefined();
			expect(await applyOsWorkspaceSummary(db, snapshot)).toBeUndefined();
			expect(
				await applyOsWorkspaceSummary(db, { ...snapshot, revision: 11 }),
			).toMatchObject({
				revision: 11,
			});
			expect(
				await applyOsWorkspaceObjectUsage(db, {
					...report,
					organizationId: "org-2",
					usage: { ...report.usage, conversationCount: 99 },
				}),
			).toBe(false);
			expect(await listOsWorkspaceSummaries(db, "org-2")).toEqual([]);

			const stored = await getOsWorkspaceSummary(db, scope);
			expect(stored).toMatchObject({ revision: 11 });
			expect(parseOsWorkspaceSummaryPayload(stored!)).toMatchObject({
				usage: report.usage,
				runStatus: report.runStatus,
			});
		} finally {
			await close();
		}
	},
	30_000,
);
