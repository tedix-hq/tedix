import { createMigratedPostgres } from "../test/test-postgres";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { describeGovernanceConformance } from "@tedix/agent-governance/conformance";
import { createInMemoryAdapters } from "@tedix/agent-governance/in-memory";
import { TediMemoryAdapter } from "./tedi-memory-adapter";
import { appendTediMemoryDocumentVersion } from "./tedi-memory/documents";
import { sharedTediMemoryStore } from "./tedi-memory-store";

const scope = { organizationId: "org-test", tediId: "tedi-test" };
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-test', 'Example', 'example'), ('other-org', 'Other', 'other');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-test', 'org-test', 'Example', 'example'),
			('other-tedi', 'org-test', 'Other', 'other');
	`);
	const adapter = (s: typeof scope) =>
		new TediMemoryAdapter(sharedTediMemoryStore(db, s), s);
	return { db, adapter, memory: adapter(scope) };
}
describe("Tedi memory", () => {
	let fixtures: Awaited<ReturnType<typeof fixture>>[];
	beforeEach(async () => {
		fixtures = [await fixture(), await fixture()];
	});
	describeGovernanceConformance("Tedi memory conformance", () => ({
		...createInMemoryAdapters(),
		memory: fixtures.shift()!.memory,
	}));
});
it("maps legacy versions and fences organization, tedi, and competing revisions", async () => {
	const { db, adapter, memory } = await fixture();
	const params = {
		...scope,
		id: "legacy",
		kind: "core" as const,
		name: "core",
		baseVersion: 0,
		sections: { project: "Short lesson" },
		charCount: 12,
		authorType: "reflection" as const,
		authorId: scope.tediId,
		changeSummary: "Replaced a section",
		createdAt: "2026-11-19T10:00:00.000Z",
		keepVersions: 20,
	};
	await appendTediMemoryDocumentVersion(db, params);
	const legacy = (await memory.read("core/"))!.current;
	expect(legacy).toMatchObject({
		revisionId: "legacy",
		revision: 1,
		value: params.sections,
		review: "pending",
		provenance: {
			actor: { id: scope.tediId, kind: "tedi" },
			source: { surface: "tedi_memory_reflection" },
		},
	});
	const otherStores = [
		adapter({ ...scope, organizationId: "other-org" }),
		adapter({ ...scope, tediId: "other-tedi" }),
	];
	for (const other of otherStores) {
		expect(await other.list()).toEqual([]);
		await expect(
			other.review("legacy", "approve", { id: "reviewer", kind: "user" }),
		).rejects.toThrow("Unknown memory revision");
		await expect(
			other.rollback("core/", "legacy", legacy.provenance),
		).rejects.toThrow("not a revision");
	}
	const reviewed = await memory.review("legacy", "approve", {
		id: "reviewer",
		kind: "user",
	});
	expect((await adapter(scope).read("core/"))?.approved).toEqual(reviewed);
	expect(
		await memory.appendDocument({ ...params, id: "competing" }),
	).toBeNull();
	expect(await memory.history("core/")).toHaveLength(1);
	const note = await memory.write({
		key: "core",
		value: { description: "A note", content: { nested: ["Separate note"] } },
		provenance: legacy.provenance,
	});
	expect((await memory.read("core"))?.current).toEqual(note);
	expect((await memory.read("core/"))?.current.value).toEqual(params.sections);
});
