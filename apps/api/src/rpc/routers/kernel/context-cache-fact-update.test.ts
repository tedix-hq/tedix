import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../../test/core-postgres";
import * as appQueries from "@tedix/db/queries/apps";
import * as workflowQueries from "@tedix/db/queries/cognitive/skill-catalog";
import { createFact, updateFact } from "@tedix/db/queries/memory-graph/facts";
import * as tediQueries from "@tedix/db/queries/tedi-roster";
import { describe, expect, it, vi } from "vite-plus/test";
import { KernelContextCache } from "../../../kernel/context-cache";
import { assembleHomeContext } from "./context-assembly";
import { renderHomeContextPrompt } from "./context-render";

describe("Home fact freshness with a warm context cache", () => {
	it("renders an updated fact on the next turn and withholds it after archival", async () => {
		const sqlite = await migratedCoreFixture();
		await seedCoreOrganizations(sqlite.db, "org-fixture");
		// Only memory persistence is under test; inventory reads warm the cache.

		const db = sqlite.db;
		vi.spyOn(tediQueries, "getTedisByOrganization").mockResolvedValue([]);
		vi.spyOn(appQueries, "getAppsByOrganization").mockResolvedValue([]);
		vi.spyOn(workflowQueries, "listKernelWorkflowCatalog").mockResolvedValue(
			[],
		);
		const contextCache = new KernelContextCache();
		try {
			await createFact(db, {
				id: "fixture-fact",
				organizationId: "org-fixture",
				content: "The fictional depot's reference code is amber-17.",
				factType: "technical",
				confidence: 1,
				priority: "core",
				visibility: "org",
				memoryScope: "org",
				usePolicy: "can_use_as_evidence",
				reviewStatus: "confirmed",
			});
			const first = await assembleHomeContext(db, "org-fixture", {
				contextCache,
			});
			expect(renderHomeContextPrompt(first)).toContain("amber-17");

			await updateFact(db, { organizationId: "org-fixture" }, "fixture-fact", {
				content: "The fictional depot's reference code is cobalt-42.",
			});
			const updated = await assembleHomeContext(db, "org-fixture", {
				contextCache,
			});
			const prompt = renderHomeContextPrompt(updated);
			expect(prompt).toContain("cobalt-42");
			expect(prompt).not.toContain("amber-17");
			expect(updated.cache?.hits).toEqual(
				expect.arrayContaining(["tedis", "apps", "workflows"]),
			);

			await updateFact(db, { organizationId: "org-fixture" }, "fixture-fact", {
				archivedAt: new Date().toISOString(),
			});
			const archived = await assembleHomeContext(db, "org-fixture", {
				contextCache,
			});
			expect(renderHomeContextPrompt(archived)).not.toContain("cobalt-42");
		} finally {
			vi.restoreAllMocks();
		}
	});
});
