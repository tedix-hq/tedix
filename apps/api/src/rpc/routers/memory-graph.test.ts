import {
	memoryFacts,
	memoryDomains,
	memoryEdges,
	tediOptimizationSignals,
	tedis,
	learningInteractionEvents,
} from "@tedix/db/schema-pg/core";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { eq } from "drizzle-orm";
import { onTestFinished } from "vite-plus/test";
import { OrganizationMemoryAdapter } from "@tedix/db/queries/memory-graph/memory-adapter";
import {
	getChangeRecord,
	listChangeRecords,
} from "../../services/organization-log";
import { installOrganizationLogFixture } from "../../../test/organization-log-fixture";
import type { BaseContext } from "../orpc";
import { learningFeedbackContractRouter } from "./learning-feedback";
import {
	learn,
	MEMORY_LEARN_INLINE_JUDGMENT_MS,
} from "./memory-graph/memory-learn";
import { review, promote } from "./memory-graph/review-lifecycle";
import {
	listRevisions,
	listRecentRevisions,
	rollbackRevision,
} from "./memory-graph/revision-rollback";
import { link, opine, synthesize } from "./memory-graph/review-reasoning";
import { gapsDetect, gapsList, gapsResolve } from "./memory-graph/gaps-health";
import { audit } from "./memory-graph/memory-audit";
import { search } from "./memory-graph/memory-search";
import { browse } from "./memory-graph/observations";
import { optimizeBacklog } from "./memory-graph/graph-optimize-backlog";
import { optimizeExecute } from "./memory-graph/graph-optimize-execute";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	resolveMemoryFactOwnership,
	resolveMemoryFactReviewUpdates,
} from "./memory-graph/memory-fact-review";

const memoryJudgment = vi.hoisted(() => ({
	route: vi.fn(async () => null as unknown),
	execute: vi.fn(),
}));
vi.mock("../../services/jev-memory-policy", () => ({
	resolveMemoryJudgmentRoute: memoryJudgment.route,
}));
vi.mock("../../services/jev-judgment", () => ({
	executeJevJudgment: memoryJudgment.execute,
}));

it("summarizes a domain only from facts the caller may read", async () => {
	const { db } = await migratedCoreFixture();
	const organizationId = "00000000-0000-4000-8000-000000000502";
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "calling-tedi");
	await seedCoreTedi(db, organizationId, "other-tedi");
	await db
		.insert(memoryDomains)
		.values({ id: "harvest", organizationId, name: "harvest" });
	const confirmed = {
		organizationId,
		domainId: "harvest",
		factType: "decision",
		reviewStatus: "confirmed",
	} as const;
	await db.insert(memoryFacts).values([
		{
			...confirmed,
			id: "org-fact",
			content: "Pick apples in September.",
			visibility: "org",
		},
		{
			...confirmed,
			id: "own-fact",
			tediId: "calling-tedi",
			content: "Own private note.",
			visibility: "private",
		},
		{
			...confirmed,
			id: "other-tedi-fact",
			tediId: "other-tedi",
			content: "Private note of another tedi.",
			visibility: "private",
		},
		{
			...confirmed,
			id: "other-person-lesson",
			content: "Private lesson of another person.",
			visibility: "private",
			metadata: { learningFeed: { ownerUserId: "another-person" } },
		},
	]);
	const summarize = (tediId?: string) =>
		createRouterClient(synthesize, {
			context: {
				db,
				organizationId,
				tediId,
				authType: "user",
				userId: "operator",
				user: { sub: "operator", permissions: ["tedis:read"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as BaseContext,
			// Naming another tedi must not borrow its private facts.
		})({ domain: "harvest", tediId: "other-tedi" });

	const person = await summarize();
	expect(person.factCount).toBe(1);
	expect(person.narrative).toContain("Pick apples in September.");
	expect(person.narrative).not.toContain("rivate");

	const tedi = await summarize("calling-tedi");
	expect(tedi.factCount).toBe(2);
	expect(tedi.narrative).toContain("Own private note.");
	expect(tedi.narrative).not.toContain("another");
});

it("only links facts visible to the calling tedi", async () => {
	const sqlite = await migratedCoreFixture();

	const db = sqlite.db;
	const organizationId = "00000000-0000-4000-8000-000000000501";
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "calling-tedi");
	await seedCoreTedi(db, organizationId, "other-tedi");
	await db.insert(memoryFacts).values([
		{
			id: "own-fact",
			organizationId,
			tediId: "calling-tedi",
			content: "A private fact owned by the caller.",
			factType: "technical",
			visibility: "private",
			reviewStatus: "confirmed",
		},
		{
			id: "other-fact",
			organizationId,
			tediId: "other-tedi",
			content: "A private fact owned by another tedi.",
			factType: "technical",
			visibility: "private",
			reviewStatus: "confirmed",
		},
		{
			id: "org-fact",
			organizationId,
			content: "A fact visible to the organization.",
			factType: "technical",
			visibility: "org",
			reviewStatus: "confirmed",
		},
	]);
	const client = createRouterClient(link, {
		context: {
			db,
			organizationId,
			tediId: "calling-tedi",
			authType: "user",
			userId: "operator",
			user: { sub: "operator", permissions: ["tedis:update"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		} as BaseContext,
	});

	for (const hiddenFactId of ["other-fact", "missing-fact"]) {
		await expect(
			client({
				sourceFactId: hiddenFactId,
				targetFactId: "org-fact",
				relationType: "related_to",
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Source fact not found",
		});
		await expect(
			client({
				sourceFactId: "org-fact",
				targetFactId: hiddenFactId,
				relationType: "related_to",
			}),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
			message: "Target fact not found",
		});
	}
	expect(await db.select().from(memoryEdges)).toEqual([]);
	await expect(
		client({
			sourceFactId: "own-fact",
			targetFactId: "org-fact",
			relationType: "related_to",
		}),
	).resolves.toMatchObject({
		edges: [{ sourceFactId: "own-fact", targetFactId: "org-fact" }],
	});
});

it("returns no memory search results or new domain rows for an unknown domain", async () => {
	const sqlite = await migratedCoreFixture();

	const db = sqlite.db;
	const client = createRouterClient(search, {
		context: {
			db,
			organizationId: "00000000-0000-4000-8000-000000000502",
			authType: "user",
			user: { sub: "reader", permissions: ["tedis:read"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		} as BaseContext,
	});

	await expect(
		client({ topicKey: "ops.rule", domain: "unknown" }),
	).resolves.toMatchObject({ results: [], query: "ops.rule" });
	expect(await db.select().from(memoryDomains)).toEqual([]);
});

it("returns only the wording in use of a team rule", async () => {
	const { db } = await migratedCoreFixture();
	const organizationId = "00000000-0000-4000-8000-000000000502";
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "calling-tedi");
	const draft = (word: string) => `Harbor reports go out ${word}.`;
	const rule = {
		organizationId,
		content: draft("weekly"),
		factType: "preference" as const,
		visibility: "org" as const,
		memoryScope: "org" as const,
		topicKey: "learning-feed:lesson:reports",
		reviewStatus: "confirmed" as const,
		usePolicy: "can_use_as_instruction" as const,
		metadata: {
			memoryAdapterRevisions: [
				{ revision: 1, revisionId: "r1", value: draft("hourly") },
			],
			managedRule: {
				origin: "mined",
				proposal: { text: draft("nightly") },
				replacedProposals: [{ text: draft("yearly") }],
			},
			learningFeed: { authored: true, retiredTexts: [draft("monthly")] },
		},
	};
	await db.insert(memoryFacts).values([
		{ ...rule, id: "in-use" },
		{ ...rule, id: "related", content: draft("weekly to the board") },
		{ ...rule, id: "waiting", reviewStatus: "pending" as const },
	]);
	await db.insert(memoryEdges).values({
		id: "related-edge",
		sourceFactId: "in-use",
		targetFactId: "related",
		relationType: "related_to",
	});
	const client = createRouterClient(
		{ audit, browse, listRevisions, search },
		{
			context: {
				db,
				organizationId,
				tediId: "calling-tedi",
				authType: "user",
				user: {
					sub: "reader",
					permissions: ["tedis:read", "mcp:memory.read"],
				},
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as BaseContext,
		},
	);
	const shown = [
		await client.search({ query: "harbor reports", includeRelated: true }),
		await client.audit({ scope: "org" }),
		await client.browse({ view: "observations" }),
	].map((result) => JSON.stringify(result));
	for (const text of shown) {
		expect(text).toContain(draft("weekly"));
		expect(text).toContain(draft("weekly to the board"));
		for (const word of ["hourly", "nightly", "yearly", "monthly"])
			expect(text).not.toContain(draft(word));
		expect(text).not.toContain('"waiting"');
	}
	expect(shown[0]).toContain("relatedFacts");
	await expect(
		client.listRevisions({ factId: "waiting" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("validates list limits for memory gaps and the optimization backlog; readers cannot detect gaps", async () => {
	const sqlite = await migratedCoreFixture();

	const db = sqlite.db;
	const client = createRouterClient(
		{ gapsDetect, gapsList, optimizeBacklog },
		{
			context: {
				db,
				organizationId: "00000000-0000-4000-8000-000000000501",
				authType: "user",
				userId: "reader",
				user: { sub: "reader", permissions: ["tedis:read"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as BaseContext,
		},
	);

	// Detection writes gap facts, so read-only members must not reach it.
	await expect(client.gapsDetect({ domain: "guides" })).rejects.toMatchObject({
		code: "FORBIDDEN",
	});
	for (const limit of [-1, 0, 1.5, 101, 10000]) {
		await expect(client.gapsList({ limit })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
		await expect(client.optimizeBacklog({ limit })).rejects.toMatchObject({
			code: "BAD_REQUEST",
		});
	}
	for (const input of [{}, { limit: 1 }, { limit: 100 }]) {
		await expect(client.gapsList(input)).resolves.toEqual({ gaps: [] });
		await expect(client.optimizeBacklog(input)).resolves.toEqual({
			curiosityItems: [],
			optimizationSignals: [],
		});
	}
	await expect(client.gapsList({ domain: "nonexistent" })).resolves.toEqual({
		gaps: [],
	});
	expect(await db.select().from(memoryDomains)).toEqual([]);
});

it("lists only gaps visible to the caller", async () => {
	const { db } = await migratedCoreFixture();
	const organizationId = "00000000-0000-4000-8000-000000000503";
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "calling-tedi");
	await seedCoreTedi(db, organizationId, "other-tedi");
	const gap = { organizationId, factType: "gap" } as const;
	await db.insert(memoryFacts).values([
		{
			...gap,
			id: "org-gap",
			content: "Org gap",
			visibility: "org",
			confidence: 0.6,
		},
		{
			...gap,
			id: "shared-gap",
			tediId: "other-tedi",
			content: "Shared gap",
			visibility: "shared",
			confidence: 0.7,
		},
		{
			...gap,
			id: "own-gap",
			tediId: "calling-tedi",
			content: "Own gap",
			visibility: "private",
			confidence: 0.8,
		},
		{
			...gap,
			id: "other-gap",
			tediId: "other-tedi",
			content: "Other private gap",
			visibility: "private",
			confidence: 0.9,
		},
	]);
	const context = {
		db,
		organizationId,
		authType: "user",
		userId: "reader",
		user: { sub: "reader", permissions: ["tedis:read"] },
		headers: new Headers(),
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		url: new URL("https://api.tedix.test/rpc/memoryGraph"),
	} as BaseContext;
	const listAsPerson = createRouterClient(gapsList, { context });
	const listAsTedi = createRouterClient(gapsList, {
		context: {
			...context,
			authType: "tedi",
			tediId: "calling-tedi",
			tediScopes: ["tedis:read"],
		},
	});

	const ids = ({ gaps }: Awaited<ReturnType<typeof listAsPerson>>) =>
		gaps.map(({ id }) => id);
	expect(ids(await listAsPerson({}))).toEqual(["shared-gap", "org-gap"]);
	expect(ids(await listAsTedi({ limit: 3 }))).toEqual([
		"own-gap",
		"shared-gap",
		"org-gap",
	]);
	expect(ids(await listAsTedi({ tediId: "other-tedi", limit: 1 }))).toEqual([
		"shared-gap",
	]);
});

it("executes active optimization signals without changing finished or foreign signals", async () => {
	const sqlite = await migratedCoreFixture();

	const db = sqlite.db;
	const organizationId = "00000000-0000-4000-8000-000000000501";
	await seedCoreOrganizations(db, organizationId, "other-org");
	await seedCoreTedi(db, organizationId, "calling-tedi");
	const resolvedAt = "2026-01-01T00:00:00.000Z";
	const signal = {
		organizationId,
		tediId: "calling-tedi",
		type: "understanding_gap" as const,
		source: "self_detected" as const,
		domain: "guides",
		evidence: [],
		suggestedAction: "Review gaps",
	};
	await db.insert(tediOptimizationSignals).values([
		{ ...signal, id: "active" },
		{ ...signal, id: "completed", status: "completed", resolvedAt },
		{ ...signal, id: "dismissed", status: "dismissed", resolvedAt },
		{ ...signal, id: "foreign", organizationId: "other-org" },
	]);
	const client = createRouterClient(optimizeExecute, {
		context: {
			db,
			organizationId,
			authType: "user",
			userId: "operator",
			user: { sub: "operator", permissions: ["tedis:update"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		} as BaseContext,
	});
	const before = await db
		.select()
		.from(tediOptimizationSignals)
		.orderBy(tediOptimizationSignals.id);

	for (const id of ["missing", "foreign"]) {
		await expect(
			client({ action: "execute_signal", id }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	}
	for (const id of ["completed", "dismissed"]) {
		await expect(
			client({ action: "execute_signal", id }),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
	}
	expect(
		await db
			.select()
			.from(tediOptimizationSignals)
			.orderBy(tediOptimizationSignals.id),
	).toEqual(before);

	await expect(
		client({ action: "execute_signal", id: "active" }),
	).resolves.toMatchObject({
		success: true,
	});
	expect(
		await db
			.select({ status: tediOptimizationSignals.status })
			.from(tediOptimizationSignals)
			.where(eq(tediOptimizationSignals.id, "active")),
	).toEqual([{ status: "executing" }]);
});

describe("resolveMemoryFactOwnership", () => {
	it("uses the forwarded unified-gateway tedi id for tedi-scoped memory", () => {
		expect(
			resolveMemoryFactOwnership({
				memoryScope: "tedi",
				forwardedTediId: "tedi-acme",
			}),
		).toEqual({ tediId: "tedi-acme", visibility: "private" });
	});

	it("rejects tedi-scoped memory without a concrete tedi owner", () => {
		expect(() => resolveMemoryFactOwnership({ memoryScope: "tedi" })).toThrow(
			"tedi-scoped memory requires a tediId",
		);
	});

	it("keeps org memory org-visible and unowned by a tedi", () => {
		expect(
			resolveMemoryFactOwnership({
				memoryScope: "org",
				forwardedTediId: "tedi-acme",
			}),
		).toEqual({ tediId: null, visibility: "org" });
	});
});

describe("resolveMemoryFactReviewUpdates", () => {
	const now = "2026-06-29T12:00:00.000Z";

	it("rejects noisy facts with safe recall defaults", () => {
		expect(
			resolveMemoryFactReviewUpdates(
				{ reviewStatus: "rejected", archived: true },
				{ now, reviewerTediId: "tedi-acme", reviewerAuthType: "service" },
			),
		).toMatchObject({
			reviewStatus: "rejected",
			usePolicy: "do_not_inject_automatically",
			priority: "background",
			archivedAt: now,
			metadata: {
				memoryLifecycle: {
					lastReview: {
						reviewedAt: now,
						reviewerTediId: "tedi-acme",
						reviewerAuthType: "service",
						reviewStatus: "rejected",
						archived: true,
					},
				},
			},
		});
	});

	it("preserves explicit lifecycle choices and existing metadata", () => {
		const updates = resolveMemoryFactReviewUpdates(
			{
				reviewStatus: "rejected",
				usePolicy: "requires_user_confirmation",
				priority: "active",
				reason: "Needs human review.",
			},
			{
				now,
				existingMetadata: {
					source: "smoke",
					memoryLifecycle: { previous: true },
				},
			},
		);

		expect(updates).toMatchObject({
			usePolicy: "requires_user_confirmation",
			priority: "active",
			metadata: {
				source: "smoke",
				memoryLifecycle: {
					previous: true,
					lastReview: {
						reason: "Needs human review.",
					},
				},
			},
		});
	});

	it("confirms facts as active and verified", () => {
		expect(
			resolveMemoryFactReviewUpdates({ reviewStatus: "confirmed" }, { now }),
		).toMatchObject({
			reviewStatus: "confirmed",
			status: "active",
			lastVerifiedAt: now,
		});
	});
});

it("records a fact review as a new organization memory revision with a readable change record", async () => {
	const sqlite = await migratedCoreFixture();

	installOrganizationLogFixture();
	const organizationId = "00000000-0000-4000-8000-000000000501";
	const db = sqlite.db;
	await seedCoreOrganizations(db, organizationId, "other-org");
	await db.insert(tedis).values({
		runtimeProfileId: "fixture-runtime",
		id: "foreign-tedi",
		organizationId: "other-org",
		name: "Foreign tedi",
		slug: "foreign-tedi",
	});
	await db.insert(memoryFacts).values({
		id: "reviewed-fact",
		organizationId,
		content: "Use the shared review procedure.",
		factType: "technical",
		memoryScope: "org",
		visibility: "org",
		reviewStatus: "pending",
		metadata: { source: "example" },
	});
	const client = createRouterClient(
		{ review, listRevisions, rollbackRevision },
		{
			context: {
				db,
				organizationId,
				authType: "user",
				userId: "reviewer",
				user: { sub: "reviewer", permissions: ["tedis:read", "tedis:update"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as BaseContext,
		},
	);
	// A foreign tedi must look exactly like a missing one, or callers can probe tedi ids.
	const probes = await Promise.all(
		["foreign-tedi", "missing-tedi"].map((tediId) =>
			client
				.review({ factId: "reviewed-fact", tediId, reviewStatus: "confirmed" })
				.then(
					() => null,
					(error: { code: string; message: string }) => ({
						code: error.code,
						message: error.message,
					}),
				),
		),
	);
	expect(probes[0]).toEqual({ code: "NOT_FOUND", message: "Tedi not found" });
	expect(probes[1]).toEqual(probes[0]);
	const { fact } = await client.review({
		factId: "reviewed-fact",
		reviewStatus: "evidence_only",
		reason: "Checked the source.",
	});
	expect(fact).toMatchObject({
		content: "Use the shared review procedure.",
		reviewStatus: "evidence_only",
		metadata: {
			source: "example",
			memoryLifecycle: {
				lastReview: {
					reviewStatus: "evidence_only",
					reason: "Checked the source.",
				},
			},
		},
	});
	const history = await new OrganizationMemoryAdapter(db, {
		organizationId,
	}).history(fact.id);
	expect(history).toHaveLength(2);
	const revision = history.at(-1)!;
	expect(revision).toMatchObject({
		review: "approved",
		reviewedBy: "reviewer",
		value: fact.content,
	});
	const record = await getChangeRecord(
		organizationId,
		revision.provenance.changeRecordId!,
	);
	expect(record).toMatchObject({
		id: revision.provenance.changeRecordId,
		resource: `memory:organization:${fact.id}`,
		operation: "review",
		outcome: "applied",
		actor: { id: "reviewer", kind: "user" },
		after: { revisionId: revision.revisionId, hash: revision.hash },
	});
	expect(
		await listChangeRecords(organizationId, {
			resource: `memory:organization:${fact.id}`,
		}),
	).toEqual([record]);

	await db
		.update(memoryFacts)
		.set({ content: "Temporary replacement.", summary: "Replacement summary." })
		.where(eq(memoryFacts.id, fact.id));
	const {
		revisions: [replacement, prior],
	} = await client.listRevisions({ factId: fact.id });
	expect(prior).toMatchObject({
		revisionId: revision.revisionId,
		review: "approved",
		provenance: { changeRecordId: record!.id },
	});
	expect(replacement!.hash).not.toBe(prior!.hash);
	await client.rollbackRevision({
		factId: fact.id,
		revisionId: prior!.revisionId,
	});
	const {
		revisions: [restored],
	} = await client.listRevisions({ factId: fact.id, limit: 1 });
	expect(restored).toMatchObject({
		hash: prior!.hash,
		rolledBackFrom: prior!.revisionId,
		review: "pending",
	});
	expect(
		await getChangeRecord(organizationId, restored!.provenance.changeRecordId!),
	).toMatchObject({
		resource: `memory:organization:${fact.id}`,
		operation: "rollback",
		outcome: "applied",
		after: { revisionId: restored!.revisionId, hash: restored!.hash },
	});
	expect(
		await db.query.memoryFacts.findFirst({ where: { id: fact.id } }),
	).toMatchObject({
		content: fact.content,
		reviewStatus: "pending",
		summary: null,
	});
	await db
		.update(memoryFacts)
		.set({ visibility: "private" })
		.where(eq(memoryFacts.id, fact.id));
	await expect(client.listRevisions({ factId: fact.id })).rejects.toMatchObject(
		{ code: "NOT_FOUND" },
	);
	await expect(
		client.rollbackRevision({ factId: fact.id, revisionId: prior!.revisionId }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("lists the newest recorded organization revisions across facts with tenant and visibility filters", async () => {
	const sqlite = await migratedCoreFixture();

	const db = sqlite.db;
	const organizationId = "00000000-0000-4000-8000-000000000503";
	await seedCoreOrganizations(db, organizationId, "another-org");
	await seedCoreTedi(db, organizationId, "example-tedi");
	const fact = {
		organizationId,
		content: "Current guide",
		factType: "technical",
		memoryScope: "org",
		visibility: "org",
	} as const;
	const receipt = (id: string, writtenAt: string, revision = 1) => ({
		revisionId: id,
		revision,
		writtenAt,
		provenance: {
			actor: { id: "guide-editor", kind: "user" },
			source: { surface: "memory_graph_review" },
		},
	});
	const newer = {
		memoryAdapterRevisions: [receipt("hidden", "2026-12-11T12:05:00Z")],
	};
	await db.insert(memoryFacts).values([
		{
			...fact,
			id: "older-fact",
			metadata: {
				memoryAdapterRevisions: [
					receipt("first", "2026-12-11T12:00:00Z"),
					receipt("third", "2026-12-11T12:02:00Z", 2),
				],
			},
		},
		{
			...fact,
			id: "shared-fact",
			visibility: "shared",
			metadata: {
				memoryAdapterRevisions: [receipt("second", "2026-12-11 12:01:00")],
			},
		},
		{ ...fact, id: "private-fact", visibility: "private", metadata: newer },
		{ ...fact, id: "tedi-fact", tediId: "example-tedi", metadata: newer },
		{
			...fact,
			id: "other-org-fact",
			organizationId: "another-org",
			metadata: newer,
		},
		{ ...fact, id: "legacy-fact" },
	]);
	const client = createRouterClient(listRecentRevisions, {
		context: {
			db,
			organizationId,
			authType: "user",
			userId: "reader",
			user: { sub: "reader", permissions: ["tedis:read"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		} as BaseContext,
	});
	const { revisions } = await client({ limit: 2 });
	expect(revisions.map((revision) => revision.revisionId)).toEqual([
		"third",
		"second",
	]);
	expect(revisions[0]).toMatchObject({
		factId: "older-fact",
		factPreview: "Current guide",
		revision: 2,
		writtenAt: "2026-12-11T12:02:00Z",
		actorKind: "user",
		actorId: "guide-editor",
		source: "memory_graph_review",
	});
});

it("demotes the least recently accessed core fact when a busy domain is at its core cap", async () => {
	const sqlite = await migratedCoreFixture();

	installOrganizationLogFixture();
	const organizationId = "00000000-0000-4000-8000-000000000503";
	const domainId = "busy-domain";
	const db = sqlite.db;
	await seedCoreOrganizations(db, organizationId);
	await db
		.insert(memoryDomains)
		.values({ id: domainId, organizationId, name: "Busy" });
	const fact = (
		id: string,
		priority: "core" | "active",
		confidence: number,
	) => ({
		id,
		organizationId,
		domainId,
		content: `Fact ${id}`,
		factType: "technical" as const,
		memoryScope: "org" as const,
		visibility: "org" as const,
		priority,
		confidence,
	});
	for (const row of [
		...Array.from({ length: 20 }, (_, i) => ({
			...fact(`core-${i}`, "core", 0.5),
			lastAccessedAt: `2026-01-${String(i + 2).padStart(2, "0")}T00:00:00Z`,
		})),
		// Outranks every core fact in a confidence-ordered search.
		...Array.from({ length: 50 }, (_, i) => fact(`active-${i}`, "active", 0.9)),
		{ ...fact("candidate", "active", 0.4), visibility: "shared" as const },
	]) {
		await db.insert(memoryFacts).values(row);
	}
	const client = createRouterClient(
		{ promote },
		{
			context: {
				db,
				organizationId,
				authType: "user",
				userId: "operator",
				user: { sub: "operator", permissions: ["tedis:update", "tedis:read"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as BaseContext,
		},
	);

	await client.promote({
		factId: "candidate",
		visibility: "shared",
		priority: "core",
	});

	const core = await db
		.select({ id: memoryFacts.id })
		.from(memoryFacts)
		.where(eq(memoryFacts.priority, "core"));
	expect(core.map((row) => row.id).sort()).toEqual(
		[
			"candidate",
			...Array.from({ length: 19 }, (_, i) => `core-${i + 1}`),
		].sort(),
	);
});

it("rejects foreign and missing learn targets without saving a fact", async () => {
	const sqlite = await migratedCoreFixture();

	installOrganizationLogFixture();
	const db = sqlite.db;
	const organizationId = "00000000-0000-4000-8000-000000000502";
	await seedCoreOrganizations(
		db,
		organizationId,
		"00000000-0000-4000-8000-000000000503",
	);
	const foreignFact = {
		id: "foreign-fact",
		organizationId: "00000000-0000-4000-8000-000000000503",
		content: "Evidence from another organization.",
		factType: "technical" as const,
	};
	await db.insert(memoryFacts).values(foreignFact);
	const client = createRouterClient(learn, {
		context: {
			db,
			organizationId,
			authType: "user",
			userId: "operator",
			user: { sub: "operator", permissions: ["tedis:update"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		} as BaseContext,
	});
	const learning = {
		content: "Use the revised guide with verified examples.",
		domain: "guides",
		factType: "technical" as const,
		memoryScope: "org" as const,
		topicKey: "guide",
	};
	for (const factId of [foreignFact.id, "missing-fact", foreignFact.id]) {
		await expect(
			client({
				...learning,
				relatedTo: [{ factId, relationType: "related_to" }],
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(await db.select({ id: memoryFacts.id }).from(memoryFacts)).toEqual([
			{ id: foreignFact.id },
		]);
	}
});

it("replaces only the same tedi's earlier note on a shared topic key", async () => {
	const sqlite = await migratedCoreFixture();

	installOrganizationLogFixture();
	const organizationId = "00000000-0000-4000-8000-000000000505";
	const db = sqlite.db;
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "first-tedi");
	await seedCoreTedi(db, organizationId, "second-tedi");
	const client = createRouterClient(learn, {
		context: {
			db,
			organizationId,
			authType: "user",
			userId: "operator",
			user: { sub: "operator", permissions: ["tedis:update"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" } as CloudflareEnv,
			url: new URL("https://api.tedix.test/rpc/memoryGraph"),
		} as BaseContext,
	});
	const note = (tediId: string, content: string) =>
		client({
			tediId,
			content,
			domain: "tools",
			factType: "technical",
			memoryScope: "graph",
			topicKey: "entity:tool:read_file",
		});
	const first = await note("first-tedi", "read_file returned an empty body.");
	const second = await note("second-tedi", "read_file needs a full path.");
	expect(second.edges).toEqual([]);
	expect(second.invalidated).toBeUndefined();

	const newer = await note("first-tedi", "read_file now returns the body.");
	expect(newer.invalidated?.map(({ factId }) => factId)).toEqual([
		first.fact.id,
	]);
	const edges = await db.select().from(memoryEdges);
	expect(
		edges.map(({ sourceFactId, targetFactId, relationType }) => ({
			sourceFactId,
			targetFactId,
			relationType,
		})),
	).toEqual([
		{
			sourceFactId: newer.fact.id,
			targetFactId: first.fact.id,
			relationType: "supersedes",
		},
	]);
	const untouched = await db.query.memoryFacts.findFirst({
		where: { id: second.fact.id, organizationId },
	});
	expect(untouched).toMatchObject({
		validTo: null,
		reviewStatus: "evidence_only",
	});
});

it("records procedure fact lifecycles with matching revisions and preserves fact defaults", async () => {
	const sqlite = await migratedCoreFixture();

	installOrganizationLogFixture();
	const organizationId = "00000000-0000-4000-8000-000000000502";
	const db = sqlite.db;
	await seedCoreOrganizations(db, organizationId);
	await seedCoreTedi(db, organizationId, "example-tedi");
	await db.insert(memoryFacts).values([
		{
			id: "private-evidence",
			organizationId,
			tediId: "example-tedi",
			content: "Use the current guide.",
			factType: "technical",
			memoryScope: "tedi",
			visibility: "private",
			reviewStatus: "confirmed",
			source: "doc://guide",
			metadata: { retained: true },
		},
		{
			id: "previous-guide",
			organizationId,
			content: "Use the previous guide.",
			factType: "technical",
			memoryScope: "org",
			visibility: "org",
			topicKey: "guide",
			reviewStatus: "confirmed",
			metadata: { retained: true },
		},
	]);
	const client = createRouterClient(
		{
			promote,
			opine,
			learn,
			gapsDetect,
			gapsResolve,
			correct: learningFeedbackContractRouter.correct,
		},
		{
			context: {
				db,
				organizationId,
				authType: "user",
				userId: "operator",
				user: { sub: "operator", permissions: ["tedis:update", "tedis:read"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as BaseContext,
		},
	);
	const { fact: promoted } = await client.promote({
		factId: "private-evidence",
		visibility: "org",
		topicKey: "guide",
	});
	expect(promoted).toMatchObject({
		content: "Use the current guide.",
		tediId: null,
		memoryScope: "org",
		source: "doc://guide",
		reviewStatus: "confirmed",
		metadata: { retained: true },
	});
	await client.promote({
		factId: promoted.id,
		visibility: "shared",
		priority: "background",
	});
	const { opinion } = await client.opine({
		question: "Which guide should we use?",
	});
	// Opine historically leaves memoryScope to the database's tedi default.
	expect(opinion).toMatchObject({
		memoryScope: "tedi",
		visibility: "org",
		reviewStatus: "pending",
		source: "reflection",
	});
	const eventId = crypto.randomUUID();
	await db.insert(learningInteractionEvents).values({
		id: eventId,
		organizationId,
		actorType: "user",
		actorId: "operator",
		clientEventId: "original",
		eventKind: "accepted",
		scopeKind: "personal",
		scopeId: "operator",
		surface: "decision_learning",
		occurredAt: new Date().toISOString(),
	});
	const learning = {
		content: "Use the revised guide with verified examples.",
		domain: "guides",
		factType: "technical" as const,
		memoryScope: "org" as const,
		topicKey: "guide",
		metadata: {
			learningFeed: {
				ownerUserId: "operator",
				autoConfirmed: true,
				evidenceEventIds: [eventId],
			},
		},
	};
	const { fact: learned } = await client.learn(learning);
	await client.learn(learning); // Verification counters must not create revisions or records.
	await client.correct({ eventId, clientEventId: crypto.randomUUID() });
	await db.insert(memoryDomains).values({
		id: "guide-detail",
		organizationId,
		name: "examples",
		parentId: learned.domainId,
	});
	const { gapsFound } = await client.gapsDetect({ domain: "guides" });
	expect(gapsFound).toHaveLength(1);
	const gap = gapsFound[0]!;
	await expect(
		client.gapsResolve({ gapId: "missing-gap", resolvedByFactId: promoted.id }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		client.gapsResolve({ gapId: gap.id, resolvedByFactId: "missing-fact" }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	await expect(
		client.gapsResolve({ gapId: promoted.id, resolvedByFactId: gap.id }),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
	const waitingRuleId = crypto.randomUUID();
	await db.insert(memoryFacts).values({
		id: waitingRuleId,
		organizationId,
		content: "Show an example in every guide.",
		factType: "preference",
		visibility: "org",
		topicKey: "learning-feed:lesson:guides",
		reviewStatus: "pending",
	});
	await expect(
		client.gapsResolve({ gapId: gap.id, resolvedByFactId: waitingRuleId }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	const notAGap = await db.query.memoryFacts.findFirst({
		where: { id: promoted.id, organizationId },
	});
	expect(notAGap?.archivedAt).toBeNull();
	await client.gapsResolve({ gapId: gap.id, resolvedByFactId: promoted.id });
	const archivedLesson = await db.query.memoryFacts.findFirst({
		where: { id: learned.id, organizationId },
	});
	expect(archivedLesson?.archivedAt).toBeTruthy();
	expect(archivedLesson?.validTo).toBeTruthy();

	const memory = new OrganizationMemoryAdapter(db, { organizationId });
	for (const [factId, operations] of [
		[promoted.id, ["create", "promote", "supersede"]],
		["previous-guide", ["supersede"]],
		[opinion.id, ["create"]],
		[learned.id, ["create", "archive"]],
		[gap.id, ["create", "archive"]],
	] as const) {
		const history = await memory.history(factId);
		const revisions = history.filter(
			(revision) => revision.provenance.changeRecordId,
		);
		expect(revisions).toHaveLength(operations.length);
		const records = await listChangeRecords(organizationId, {
			resource: `memory:organization:${factId}`,
		});
		expect(records).toHaveLength(operations.length);
		for (const [index, revision] of revisions.entries()) {
			const record = await getChangeRecord(
				organizationId,
				revision.provenance.changeRecordId!,
			);
			expect(record).toMatchObject({
				id: revision.provenance.changeRecordId,
				resource: `memory:organization:${factId}`,
				operation: operations[index],
				outcome: "applied",
				actor: { id: "operator", kind: "user" },
				after: { revisionId: revision.revisionId, hash: revision.hash },
			});
		}
	}
	const previous = await db.query.memoryFacts.findFirst({
		where: { id: "previous-guide", organizationId },
	});
	expect(previous).toMatchObject({
		reviewStatus: "superseded",
		metadata: {
			retained: true,
			invalidationReason: `Superseded by promoted fact ${promoted.id} for topic guide`,
		},
	});
	expect(previous?.validTo).toBeTruthy();
	expect(await memory.history("private-evidence")).toHaveLength(1);
});

it.each(["route lookup", "judgment"])(
	"writes an after-turn fact unjudged when %s overruns the inline cap",
	async (stalled) => {
		const sqlite = await migratedCoreFixture();

		installOrganizationLogFixture();
		const organizationId = "00000000-0000-4000-8000-000000000504";
		const db = sqlite.db;
		await seedCoreOrganizations(db, organizationId);
		await seedCoreTedi(db, organizationId, "example-tedi");
		const route = {
			mode: "enforce",
			model: "fictional/judge",
			transport: "cloudflare",
			timeoutMs: 4_000,
		};
		const started = Promise.withResolvers<void>();
		let judgmentSignal: AbortSignal | undefined;
		if (stalled === "route lookup") {
			memoryJudgment.route.mockImplementationOnce(() => {
				started.resolve();
				return new Promise(() => {});
			});
		} else {
			memoryJudgment.route.mockResolvedValueOnce(route);
			memoryJudgment.execute.mockImplementationOnce(
				(input: { signal: AbortSignal }) => {
					judgmentSignal = input.signal;
					started.resolve();
					return new Promise(() => {});
				},
			);
		}
		const client = createRouterClient(learn, {
			context: {
				db,
				organizationId,
				authType: "service-binding",
				tediScopes: ["tedis:write"],
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Tedi-Id": "example-tedi",
				}),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/rpc/memoryGraph"),
			} as unknown as BaseContext,
		});

		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		onTestFinished(() => vi.useRealTimers());
		const learning = client({
			content: "Fictional Co invoices close on the 5th.",
			domain: "observations",
			factType: "decision",
			source: "observation://2026-12-19/14:27:31/0",
			memoryScope: "tedi",
			metadata: { producer: "afterTurn" },
			sourceEvidence: {
				userTurn: "Our invoices close on the 5th.",
				assistantReply: "Noted: invoices close on the 5th.",
			},
		});
		await started.promise;
		await vi.advanceTimersByTimeAsync(MEMORY_LEARN_INLINE_JUDGMENT_MS);
		const { fact } = await learning;

		if (stalled === "judgment") expect(judgmentSignal?.aborted).toBe(true);
		expect(fact).toMatchObject({
			tediId: "example-tedi",
			reviewStatus: "pending",
			metadata: { memoryQuality: { verdict: "unavailable" } },
		});
	},
);
