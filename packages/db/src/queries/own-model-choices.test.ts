import { expect, it } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import { createMigratedPostgres } from "../test/test-postgres";
import { listTedisOnModels, markOwnModelChoices } from "./own-model-choices";
import { createTedi } from "./tedis";

// An unmarked choice moves to Tedix credits when the own provider goes.
it("marks only the choices that ran on the provider that goes", async () => {
	const { db, close } = await createMigratedPostgres();
	try {
		const own = "aws-bedrock/example-model";
		const other = "azure-openai/other-model";
		const chatModels = { hiddenRefs: [], order: [], defaultRef: own };
		await db.insert(organizations).values([
			{ id: "org-1", name: "One", slug: "one", metadata: { chatModels } },
			{ id: "org-2", name: "Two", slug: "two", metadata: { chatModels } },
		]);
		const tedi = async (organizationId: string, name: string, ref?: string) =>
			createTedi(db, {
				organizationId,
				id: `${organizationId}-${name}`,
				runtimeProfileId: "fixture-runtime",
				name,
				slug: `${organizationId}-${name}`,
				status: "active",
				runtimeOverrides: ref
					? { agents: { defaults: { model: { primary: ref, fallbacks: [] } } } }
					: { note: "kept" },
			});
		await tedi("org-1", "own", own);
		await tedi("org-1", "other", other);
		await tedi("org-1", "none");
		await tedi("org-2", "own", own);
		await markOwnModelChoices(db, "org-1", [own]);

		const saved = await db.query.tedis.findMany({
			columns: { organizationId: true, name: true, runtimeOverrides: true },
			orderBy: { organizationId: "asc", name: "asc" },
		});
		const model = (primary: string, ownRef?: string) => ({
			agents: {
				defaults: {
					model: { primary, fallbacks: [], ...(ownRef ? { ownRef } : {}) },
				},
			},
		});
		expect(saved.map((row) => row.runtimeOverrides)).toEqual([
			{ note: "kept" },
			model(other),
			model(own, own),
			model(own),
		]);
		const orgs = await db.query.organizations.findMany({
			columns: { metadata: true },
			orderBy: { id: "asc" },
		});
		expect(orgs.map(({ metadata }) => metadata)).toEqual([
			{ chatModels: { ...chatModels, defaultOwnRef: own } },
			{ chatModels },
		]);
		expect(await listTedisOnModels(db, "org-1", [own])).toMatchObject([
			{ name: "own", modelRef: own },
		]);
	} finally {
		await close();
	}
});
