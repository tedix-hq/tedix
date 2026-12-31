import { MemoryBrowseOutputSchema } from "@tedix/api-contract/schemas/memory-browser";
import { OrganizationFactRevisionHistorySchema } from "@tedix/api-contract/schemas/memory-revision";
import { afterEach, expect, test } from "vite-plus/test";
import { handleLocalRpc, resetLocalFixtures } from "./local-fixtures";

afterEach(resetLocalFixtures);

function rpc(procedure: string, input: object) {
	const result = handleLocalRpc(`/api/rpc/memoryGraph/${procedure}`, "POST", {
		json: input,
	});
	expect(result?.status).toBe(200);
	return (result?.body as { json: unknown }).json;
}

const browse = (factId: string) =>
	MemoryBrowseOutputSchema.parse(
		rpc("browse", { view: "observations", factId }),
	).facts;
const history = (factId: string, includeContent?: boolean) =>
	OrganizationFactRevisionHistorySchema.parse(
		rpc("listRevisions", { factId, includeContent }),
	).revisions;

test("sample Brain writes update browse, versions and related facts together", () => {
	const factId = "fixture-memory-1";
	const relatedId = "fixture-memory-3";
	const original = browse(factId)[0]!.content;
	const firstVersion = history(factId)[0]!;
	const related = () => rpc("graph/traverse", { startFactId: relatedId });

	const corrected = "Check the tool namespace before use.";
	rpc("correct", { factId, content: corrected });
	expect(browse(factId)[0]).toMatchObject({
		content: corrected,
		summary: null,
	});
	expect(history(factId).map(({ revision }) => revision)).toEqual([2, 1]);
	expect(history(factId)[1]?.content).toBeUndefined();
	expect(history(factId, true).map(({ content }) => content)).toEqual([
		corrected,
		original,
	]);
	expect(related()).toMatchObject({
		facts: expect.arrayContaining([
			expect.objectContaining({ factId, content: corrected }),
		]),
	});

	rpc("rollbackRevision", { factId, revisionId: firstVersion.revisionId });
	expect(browse(factId)[0]?.content).toBe(original);
	expect(history(factId)[0]).toMatchObject({
		revision: 3,
		review: "pending",
		rolledBackFrom: firstVersion.revisionId,
	});
	expect(related()).toMatchObject({
		facts: expect.arrayContaining([
			expect.objectContaining({ factId, content: original }),
		]),
	});

	rpc("forget", { factId });
	expect(browse(factId)).toEqual([]);
	expect(related()).toMatchObject({
		facts: [{ factId: relatedId }],
		edges: [],
	});
	for (const procedure of ["listRevisions", "rollbackRevision"]) {
		expect(
			handleLocalRpc(`/api/rpc/memoryGraph/${procedure}`, "POST", {
				json: { factId, revisionId: firstVersion.revisionId },
			})?.status,
		).toBe(404);
	}
});
