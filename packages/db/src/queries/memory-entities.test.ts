import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { coreTable } from "../core-store/client";
import { memoryFacts } from "../schema/memory-facts";
import { memoryEntityAliases } from "../schema/memory-entities";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { createPGliteFacade } from "../test/pglite-facade";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient, type DbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import {
	createMemoryEntity,
	getMemoryEntity,
	listMemoryEntities,
	type MemoryEntityGovernanceError,
} from "./memory-entities";
import {
	getMemoryEntityMentionState,
	listMemoryEntityCandidates,
	recordMemoryEntityMention,
} from "./memory-entity-mentions";
import {
	listMemoryEntityResolutionProposals,
	listRecentPeopleFacts,
	listMemoryEntityResolutionDecisions,
} from "./memory-entity-resolution-reads";
import {
	proposeMemoryEntityResolution,
	proposeMemoryEntityResolutionRollback,
	reviewMemoryEntityResolutionProposal,
} from "./memory-entity-resolution";

async function fixture(store: "d1" | "postgres") {
	let db: DbClient;
	if (store === "d1") {
		const sqlite = createMigratedSqlite();
		onTestFinished(() => sqlite.close());
		db = createDbClient(createD1Facade(sqlite));
	} else {
		const fixture = await createPGliteFacade();
		onTestFinished(fixture.close);
		db = fixture.db;
		for (const migration of readMigrationFiles({
			migrationsFolder: fileURLToPath(
				new URL("../../drizzle-pg", import.meta.url),
			),
		}))
			for (const ddl of migration.sql) await fixture.engine.exec(ddl);
	}
	await db.run(
		sql`INSERT INTO organizations(id, name, slug) VALUES ('org-1', 'Org', 'org-1'), ('org-2', 'Other', 'org-2')`,
	);
	return db;
}

const T0 = "2026-07-26T12:00:00.000Z";
const T1 = "2026-07-26T12:01:00.000Z";
const T2 = "2026-07-26T12:02:00.000Z";
const T3 = "2026-07-26T12:03:00.000Z";
const T4 = "2026-07-26T12:04:00.000Z";
const T5 = "2026-07-26T12:05:00.000Z";

function seedMention(
	db: DbClient,
	id = "mention-1",
	overrides: Partial<Parameters<typeof recordMemoryEntityMention>[1]> = {},
) {
	return recordMemoryEntityMention(db, {
		id,
		organizationId: "org-1",
		occurrenceKey: `doc:1:12:16:${id}`,
		sourceUri: "doc://architecture.md",
		sourceContentHash: "sha256:source",
		surfaceForm: "Cloudflare",
		proposedType: "organization",
		charStart: 12,
		charEnd: 22,
		extractor: "context-core",
		extractorVersion: "2",
		modelId: "gpt-test",
		harnessVersionId: "harness-1",
		confidence: 0.91,
		evidence: { excerpt: "Cloudflare Workers" },
		createdAt: T0,
		...overrides,
	});
}

function seedEntity(db: DbClient, id: string, organizationId = "org-1") {
	return createMemoryEntity(db, {
		id,
		organizationId,
		entityType: "organization",
		displayName: id,
		now: T0,
	});
}

function propose(
	db: DbClient,
	id: string,
	targetEntityId: string,
	proposedAt: string,
	scope = { organizationId: "org-1", mentionId: "mention-1" },
) {
	return proposeMemoryEntityResolution(db, {
		...scope,
		id,
		clientProposalKey: id,
		targetEntityId,
		confidence: 0.8,
		rationale: "Exact source identity",
		proposedBy: { type: "external_agent", id: "codex-1" },
		proposedAt,
	});
}

function reviewInput(decisionId: string, reviewedAt: string) {
	return {
		organizationId: "org-1",
		decisionId,
		expectedDecisionVersion: 0,
		reviewer: { type: "tedi" as const, id: "cto" },
		reviewRationale: "Source checked",
		reviewedAt,
	};
}

const stores = ["d1", "postgres"] as const;

describe.each(stores)("entity evidence (%s)", (store) => {
	it("keeps mentions immutable and idempotent", async () => {
		const db = await fixture(store);
		const first = await seedMention(db);
		await expect(seedMention(db, first.id, { createdAt: T1 })).resolves.toEqual(
			first,
		);

		await expect(
			db.run(
				sql`UPDATE memory_entity_mentions SET surface_form = 'Changed' WHERE id = ${first.id}`,
			),
		).rejects.toMatchObject(
			store === "d1"
				? { cause: { message: expect.stringMatching(/immutable/) } }
				: { message: expect.stringMatching(/immutable/) },
		);
		await expect(
			seedMention(db, first.id, { surfaceForm: "Different" }),
		).rejects.toMatchObject<Partial<MemoryEntityGovernanceError>>({
			reason: "immutable_mention_conflict",
		});
	});

	it("reuses an entity on retry and finds its names only within its tenant", async () => {
		const db = await fixture(store);
		const input = {
			id: "entity-cf",
			organizationId: "org-1",
			entityType: "organization" as const,
			displayName: "Cloudflare, Inc.",
			now: T0,
		};
		const entity = await createMemoryEntity(db, input);
		await expect(
			createMemoryEntity(db, { ...input, now: T1 }),
		).resolves.toEqual(entity);
		expect(
			await db.all(
				sql`SELECT event_id FROM graph_projection_outbox WHERE entity_kind = 'entity' AND entity_id = 'entity-cf'`,
			),
		).toHaveLength(1);
		await db.insert(coreTable(db, memoryEntityAliases)).values({
			id: "alias-cf",
			organizationId: "org-1",
			entityId: "entity-cf",
			surfaceForm: "Cloudflare",
			normalizedForm: "cloudflare",
			aliasKind: "synonym",
			locale: "und",
			confidence: 1,
			reviewStatus: "confirmed",
			validFrom: T0,
			createdAt: T0,
		});
		expect(
			await listMemoryEntityCandidates(db, {
				organizationId: "org-1",
				surface: "  CLOUDFLARE ",
			}),
		).toEqual([{ entity, matchedBy: "alias", aliasId: "alias-cf" }]);
		expect(
			await listMemoryEntityCandidates(db, {
				organizationId: "org-1",
				surface: "Cloudflare, Inc.",
			}),
		).toEqual([{ entity, matchedBy: "canonical", aliasId: null }]);
		expect(
			await listMemoryEntityCandidates(db, {
				organizationId: "org-2",
				surface: "Cloudflare",
			}),
		).toEqual([]);
		expect(
			await getMemoryEntity(db, {
				organizationId: "org-2",
				entityId: entity.id,
			}),
		).toBeNull();
	});
});

describe.each(stores)("temporal resolution (%s)", (store) => {
	it("pages only this tenant's pending proposals and entities", async () => {
		const db = await fixture(store);
		await seedEntity(db, "entity-b");
		await seedEntity(db, "entity-a");
		await seedEntity(db, "entity-x", "org-2");
		await seedMention(db);
		await seedMention(db, "mention-2");
		await seedMention(db, "mention-3");
		await seedMention(db, "mention-x", { organizationId: "org-2" });
		await propose(db, "decision-1", "entity-a", T1);
		await propose(db, "decision-2", "entity-b", T2, {
			organizationId: "org-1",
			mentionId: "mention-2",
		});
		await propose(db, "decision-3", "entity-a", T3, {
			organizationId: "org-1",
			mentionId: "mention-3",
		});
		await propose(db, "decision-x", "entity-x", T4, {
			organizationId: "org-2",
			mentionId: "mention-x",
		});
		await reviewMemoryEntityResolutionProposal(db, {
			...reviewInput("decision-1", T4),
			outcome: "reject",
		});

		const first = await listMemoryEntityResolutionProposals(db, {
			organizationId: "org-1",
			limit: 1,
		});
		expect(first.proposals).toMatchObject([
			{
				decision: { id: "decision-3" },
				mention: { id: "mention-3" },
				candidateEntity: { id: "entity-a" },
			},
		]);
		expect(first.next).toEqual({ at: T3, id: "decision-3" });
		const rest = await listMemoryEntityResolutionProposals(db, {
			organizationId: "org-1",
			before: first.next ?? undefined,
		});
		expect(rest.proposals.map((item) => item.decision.id)).toEqual([
			"decision-2",
		]);
		expect(rest.next).toBeNull();

		const entities = await listMemoryEntities(db, {
			organizationId: "org-1",
			limit: 1,
		});
		expect(entities).toMatchObject({
			entities: [{ id: "entity-a" }],
			nextAfterId: "entity-a",
		});
		expect(
			await listMemoryEntities(db, {
				organizationId: "org-1",
				afterId: entities.nextAfterId ?? undefined,
			}),
		).toMatchObject({
			entities: [{ id: "entity-b" }],
			nextAfterId: null,
		});
	});

	it("requires independent review and preserves history through reassignment and rollback", async () => {
		const db = await fixture(store);
		await seedEntity(db, "entity-a");
		await seedEntity(db, "entity-b");
		await seedMention(db);

		const first = await propose(db, "decision-1", "entity-a", T1);
		const firstReview = {
			...reviewInput(first.id, T2),
			outcome: "accept" as const,
			resolutionId: "resolution-1",
		};
		await expect(
			reviewMemoryEntityResolutionProposal(db, {
				...firstReview,
				reviewer: { type: "external_agent", id: "codex-1" },
			}),
		).rejects.toMatchObject<Partial<MemoryEntityGovernanceError>>({
			reason: "reviewer_not_independent",
		});
		await reviewMemoryEntityResolutionProposal(db, firstReview);

		const second = await propose(db, "decision-2", "entity-b", T3);
		await reviewMemoryEntityResolutionProposal(db, {
			...reviewInput(second.id, T4),
			outcome: "accept",
			resolutionId: "resolution-2",
		});

		const rollback = await proposeMemoryEntityResolutionRollback(db, {
			id: "decision-3",
			organizationId: "org-1",
			clientProposalKey: "rollback-2",
			rollbackOfDecisionId: second.id,
			rationale: "Disambiguating source was retracted",
			proposedBy: { type: "user", id: "owner-1" },
			proposedAt: T4,
		});
		await reviewMemoryEntityResolutionProposal(db, {
			...reviewInput(rollback.id, T5),
			outcome: "accept",
			resolutionId: "resolution-3",
		});

		const state = await getMemoryEntityMentionState(db, {
			organizationId: "org-1",
			mentionId: "mention-1",
		});
		expect(state?.head).toMatchObject({
			version: 3,
			currentResolutionId: "resolution-3",
			currentEntityId: "entity-a",
			lastDecisionId: "decision-3",
		});
		const temporal = await db.all<{
			id: string;
			entity_id: string;
			status: string;
			valid_from: string;
			valid_to: string | null;
		}>(
			sql`SELECT id, entity_id, status, valid_from, valid_to FROM memory_entity_resolutions ORDER BY valid_from`,
		);
		expect(
			temporal.map(({ id, entity_id, status, valid_from, valid_to }) => [
				id,
				entity_id,
				status,
				valid_from,
				valid_to,
			]),
		).toEqual([
			["resolution-1", "entity-a", "revoked", T2, T4],
			["resolution-2", "entity-b", "revoked", T4, T5],
			["resolution-3", "entity-a", "active", T5, null],
		]);
		const decisions = await listMemoryEntityResolutionDecisions(db, {
			organizationId: "org-1",
			mentionId: "mention-1",
		});
		expect(decisions).toMatchObject([
			{ id: first.id, status: "accepted" },
			{ id: second.id, status: "accepted" },
			{ id: rollback.id, status: "accepted", rollbackOfDecisionId: second.id },
		]);
		await expect(
			db.run(
				sql`UPDATE memory_entity_resolution_decisions SET rationale = 'rewrite' WHERE id = 'decision-2'`,
			),
		).rejects.toMatchObject(
			store === "d1"
				? {
						cause: {
							message: expect.stringMatching(/terminal.*immutable/),
						},
					}
				: { message: expect.stringMatching(/terminal.*immutable/) },
		);

		const events = await db.all<{
			entity_id: string;
			operation: string;
			payload: string | { validTo?: string | null } | null;
		}>(
			sql`SELECT entity_id, operation, payload FROM graph_projection_outbox WHERE entity_kind = 'entity_resolution' ORDER BY sequence`,
		);
		expect(
			events.map(({ entity_id, operation, payload }) => {
				const data: { validTo?: string | null } | null =
					typeof payload === "string" ? JSON.parse(payload) : payload;
				return [entity_id, operation, data?.validTo ?? null];
			}),
		).toEqual([
			["resolution-1", "upsert", null],
			["resolution-1", "delete", T4],
			["resolution-2", "upsert", null],
			["resolution-2", "delete", T5],
			["resolution-3", "upsert", null],
		]);
	});

	it("leaves the winning resolution intact and the stale proposal pending", async () => {
		const db = await fixture(store);
		await seedEntity(db, "entity-a");
		await seedEntity(db, "entity-b");
		await seedMention(db);
		const [left, right] = await Promise.all([
			propose(db, "decision-left", "entity-a", T1),
			propose(db, "decision-right", "entity-b", T1),
		]);
		await reviewMemoryEntityResolutionProposal(db, {
			...reviewInput(left.id, T2),
			outcome: "accept",
			resolutionId: "resolution-left",
		});
		await expect(
			reviewMemoryEntityResolutionProposal(db, {
				...reviewInput(right.id, T3),
				outcome: "accept",
				resolutionId: "resolution-right",
			}),
		).rejects.toMatchObject<Partial<MemoryEntityGovernanceError>>({
			reason: "state_changed",
		});
		const state = await getMemoryEntityMentionState(db, {
			organizationId: "org-1",
			mentionId: "mention-1",
		});
		expect(state?.head).toMatchObject({
			version: 1,
			currentResolutionId: "resolution-left",
			currentEntityId: "entity-a",
		});
		const rejection = {
			...reviewInput(right.id, T4),
			outcome: "reject" as const,
		};
		expect(
			await reviewMemoryEntityResolutionProposal(db, rejection),
		).toMatchObject({
			decision: { status: "rejected", version: 1 },
			idempotent: false,
		});
		expect(
			await reviewMemoryEntityResolutionProposal(db, rejection),
		).toMatchObject({ resolution: null, idempotent: true });
	});
});

it("recalls recent Postgres people facts without crossing tenant boundaries", async () => {
	const db = await fixture("postgres");
	for (const [id, organizationId, proposedType, updatedAt] of [
		["person", "org-1", "person", T2],
		["old", "org-1", "person", T0],
		["tool", "org-1", "tool", T2],
		["foreign", "org-2", "person", T4],
	] as const) {
		await db.insert(coreTable(db, memoryFacts)).values({
			id,
			organizationId,
			content: id,
			factType: "technical",
			updatedAt,
		});
		await seedMention(db, `mention-${id}`, {
			organizationId,
			sourceFactId: id,
			surfaceForm: id,
			proposedType,
		});
	}
	await expect(
		seedMention(db, "wrong-org", {
			organizationId: "org-2",
			sourceFactId: "person",
			proposedType: "person",
		}),
	).rejects.toMatchObject({ reason: "source_fact_not_found" });
	const scope = { organizationId: "org-1", since: T1 };
	expect(
		(await listRecentPeopleFacts(db, scope)).map((fact) => fact.id),
	).toEqual(["person"]);
});
