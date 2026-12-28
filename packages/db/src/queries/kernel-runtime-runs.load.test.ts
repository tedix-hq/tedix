import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { countActiveDelegatedRunsByTedi } from "./kernel-run-reads";
import { organizations } from "../schema-pg/tables/access";
import { kernelRuntimeRuns } from "../schema-pg/tables/kernel";
import { tedis } from "../schema-pg/tables/tedis";

describe("live delegated load", () => {
	it("counts only fresh queued or running delegations in the organization", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db.insert(organizations).values([
			{ id: "org-globex", name: "Globex", slug: "globex" },
			{ id: "org-initech", name: "Initech", slug: "initech" },
		]);
		await db.insert(tedis).values([
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-builder",
				organizationId: "org-globex",
				name: "Builder",
				slug: "builder",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-reviewer",
				organizationId: "org-globex",
				name: "Reviewer",
				slug: "reviewer",
			},
			{
				runtimeProfileId: "fixture-runtime",
				id: "tedi-foreign",
				organizationId: "org-initech",
				name: "Foreign",
				slug: "foreign",
			},
		]);
		const fresh = "2026-10-21T12:00:00.000Z";
		const row = (
			id: string,
			fields: Partial<typeof kernelRuntimeRuns.$inferInsert>,
		) => ({
			id,
			organizationId: "org-globex",
			conversationId: "home:main",
			status: "running" as const,
			delegatedTediId: "tedi-builder",
			updatedAt: fresh,
			...fields,
		});
		await db.insert(kernelRuntimeRuns).values([
			row("run-1", {}),
			row("run-2", { status: "queued" }),
			// The stored legacy timestamp spelling still counts.
			row("run-3", { updatedAt: "2026-10-21 11:30:00" }),
			row("run-4", { delegatedTediId: "tedi-reviewer" }),
			row("run-5", { status: "completed" }),
			row("run-6", { status: "requires_approval" }),
			row("run-7", { updatedAt: "2026-10-20T01:00:00.000Z" }),
			row("run-8", {
				organizationId: "org-initech",
				delegatedTediId: "tedi-foreign",
			}),
			row("run-9", { delegatedTediId: null }),
		]);
		const load = await countActiveDelegatedRunsByTedi(db, {
			organizationId: "org-globex",
			updatedSince: "2026-10-21T06:00:00.000Z",
		});
		expect(Object.fromEntries(load)).toEqual({
			"tedi-builder": 3,
			"tedi-reviewer": 1,
		});
	});
});
