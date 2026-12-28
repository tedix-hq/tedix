import { createMigratedPostgres } from "../test/test-postgres";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { memoryFacts } from "../schema-pg/tables/memory";
import {
	countLinkableSameDomainFacts,
	evaluateFactAdmission,
	sweepExpiredProbationFacts,
} from "./fact-lifecycle";

const NOW = new Date("2026-07-16T03:00:00.000Z");

function daysAgo(days: number): string {
	return new Date(NOW.getTime() - days * 24 * 60 * 60 * 1000).toISOString();
}

type Fact = typeof memoryFacts.$inferInsert;

async function fixture(facts: (Pick<Fact, "id"> & Partial<Fact>)[]) {
	const { db, pg, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'Org 1', 'org-1'), ('org-2', 'Org 2', 'org-2');
		INSERT INTO memory_domains (id, organization_id, name) VALUES
			('domain-1', 'org-1', 'Domain 1'), ('domain-2', 'org-1', 'Domain 2');
	`);
	for (const fact of facts) {
		await pg.insert(memoryFacts).values({
			organizationId: "org-1",
			domainId: "domain-1",
			content: "Fact under test",
			factType: "technical",
			status: "probation",
			createdAt: daysAgo(30),
			...fact,
		});
	}
	const getFact = (id: string) =>
		pg
			.select()
			.from(memoryFacts)
			.where(eq(memoryFacts.id, id))
			.then(([row]) => row);
	return { db, pg, getFact };
}

describe("evaluateFactAdmission", () => {
	const noSignals = {
		relatedFactCount: 0,
		topicKeyMatches: 0,
		hasTopicKey: false,
		similarSameDomainCount: 0,
	};

	it("shortens probation and caps confidence for enforced unlinked facts", () => {
		expect(evaluateFactAdmission(noSignals, { enforced: true })).toMatchObject({
			linkage: "unlinked",
			ttlDays: 7,
			confidenceCeiling: 0.5,
		});
	});

	it.each([
		["explicit relationships", { relatedFactCount: 1 }],
		["topic-key supersession", { topicKeyMatches: 1 }],
		["a stable topic key", { hasTopicKey: true }],
		["same-domain similarity", { similarSameDomainCount: 1 }],
	] as const)(
		"%s allows normal probation with no confidence cap",
		(_, signal) => {
			expect(evaluateFactAdmission({ ...noSignals, ...signal })).toMatchObject({
				linkage: "linked",
				ttlDays: 14,
				confidenceCeiling: null,
			});
		},
	);

	it("keeps normal probation and confidence for producers outside enforcement", () => {
		expect(evaluateFactAdmission(noSignals, { enforced: false })).toMatchObject(
			{
				linkage: "unlinked",
				ttlDays: 14,
				confidenceCeiling: null,
			},
		);
	});
});

it("counts similar live facts in the same organization and domain", async () => {
	const similar = "the wrangler account token expired again during deploy";
	const { db } = await fixture([
		{ id: "similar", content: similar },
		{ id: "other-domain", content: similar, domainId: "domain-2" },
		{ id: "other-org", content: similar, organizationId: "org-2" },
		{ id: "archived", content: similar, archivedAt: daysAgo(1) },
		{ id: "invalidated", content: similar, validTo: daysAgo(1) },
		{ id: "unrelated", content: "marketing sentence about croissants" },
		{ id: "short-words", content: "the was" },
	]);

	expect(
		await countLinkableSameDomainFacts(
			db,
			"org-1",
			"domain-1",
			"the wrangler deploy failed because the account token was expired",
		),
	).toBe(1);
});

describe("sweepExpiredProbationFacts", () => {
	it("archives only eligible facts using their own TTL and preserves archive metadata", async () => {
		const admission = { linkage: "unlinked", ttlDays: 7 };
		const { db, pg } = await fixture([
			{ id: "expired", createdAt: "2026-07-01 03:00:00" },
			{
				id: "short-ttl",
				createdAt: daysAgo(8),
				metadata: { brainAdmission: admission },
			},
			{ id: "normal-ttl", createdAt: daysAgo(8) },
			{ id: "retrieved", accessCount: 2 },
			{ id: "active", status: "active" },
			{ id: "already-archived", archivedAt: daysAgo(2) },
			{ id: "invalidated", validTo: daysAgo(3) },
		]);

		const { archivedIds } = await sweepExpiredProbationFacts(db, { now: NOW });
		expect(archivedIds).toEqual(["expired", "short-ttl"]);

		const facts = await pg
			.select({
				id: memoryFacts.id,
				archivedAt: memoryFacts.archivedAt,
				metadata: memoryFacts.metadata,
			})
			.from(memoryFacts)
			.orderBy(memoryFacts.id);
		expect(facts).toMatchObject([
			{ id: "active", archivedAt: null },
			{ id: "already-archived", archivedAt: daysAgo(2) },
			{
				id: "expired",
				archivedAt: NOW.toISOString(),
				metadata: { archiveReason: "probation-ttl-sweep" },
			},
			{ id: "invalidated", archivedAt: null },
			{ id: "normal-ttl", archivedAt: null },
			{ id: "retrieved", archivedAt: null },
			{
				id: "short-ttl",
				archivedAt: NOW.toISOString(),
				metadata: { brainAdmission: admission },
			},
		]);
	});

	it.each([
		{
			budget: "default",
			options: {},
			archivedIds: ["a1", "a2", "b1", "b2"],
			perOrg: { "org-1": 2, "org-2": 2 },
		},
		{
			budget: "two batches",
			options: { maxBatchesPerOrg: 2 },
			archivedIds: ["a1", "a2", "a3", "a4", "b1", "b2", "b3"],
			perOrg: { "org-1": 4, "org-2": 3 },
		},
	])(
		"sweeps the oldest eligible facts per org with $budget",
		async ({ options, archivedIds, perOrg }) => {
			const { db } = await fixture([
				...["a5", "a4", "a3", "a2", "a1"].map((id, index) => ({
					id,
					createdAt: daysAgo(20 + index),
				})),
				...["b3", "b2", "b1"].map((id, index) => ({
					id,
					organizationId: "org-2",
					createdAt: daysAgo(20 + index),
				})),
			]);
			const result = await sweepExpiredProbationFacts(db, {
				now: NOW,
				perOrgLimit: 2,
				...options,
			});

			expect(result.archivedIds.sort()).toEqual(archivedIds);
			expect(result.perOrg).toEqual(perOrg);
		},
	);

	it("previews one batch without archiving the candidate", async () => {
		const { db, getFact } = await fixture([{ id: "expired" }]);
		const result = await sweepExpiredProbationFacts(db, {
			now: NOW,
			dryRun: true,
			perOrgLimit: 1,
			maxBatchesPerOrg: 2,
		});

		expect(result.archivedIds).toEqual(["expired"]);
		expect(await getFact("expired")).toMatchObject({ archivedAt: null });
	});
});
