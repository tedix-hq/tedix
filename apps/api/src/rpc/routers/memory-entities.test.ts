import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import {
	createMemoryEntity,
	MemoryEntityGovernanceError,
} from "@tedix/db/queries/memory-entities";
import * as resolution from "@tedix/db/queries/memory-entity-resolution";
import { recordMemoryEntityMention } from "@tedix/db/queries/memory-entity-mentions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { sql } from "drizzle-orm";
import { describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import {
	hasMemoryEntityGovernanceAuthority,
	memoryEntitiesContractRouter,
	resolveMemoryEntityActor,
} from "./memory-entities";

describe("memory entity governance access", () => {
	it("uses verified external-agent identity before every ambient credential", () => {
		expect(
			resolveMemoryEntityActor({
				authType: "service-binding",
				externalAgentPrincipalId: "external-agent-1",
				tediId: "tedi-1",
				user: { sub: "owner-1" } as never,
				apiKey: {
					id: "key-1",
					organizationId: "org-1",
					name: "operator",
				},
				organizationId: "org-1",
				serviceAccount: { clientId: "gateway" },
			}),
		).toEqual({ type: "external_agent", id: "external-agent-1" });
		expect(
			hasMemoryEntityGovernanceAuthority({
				authType: "service-binding",
				externalAgentPrincipalId: "external-agent-1",
				tediId: "cto",
				tediScopes: ["platform:admin"],
			}),
		).toBe(false);
	});

	it("collapses API-key identities to the organization authority root", () => {
		expect(
			resolveMemoryEntityActor({
				authType: "apikey",
				organizationId: "org-1",
				apiKey: {
					id: "key-17",
					organizationId: "org-1",
					name: "governor",
					scopes: ["platform:admin"],
				},
			}),
		).toEqual({ type: "api_key", id: "organization:org-1" });
	});

	it("allows only explicit owner/admin or admin-scoped tedi authority", () => {
		expect(
			hasMemoryEntityGovernanceAuthority({
				authType: "user",
				userRole: "owner",
				user: { sub: "owner-1" } as never,
			}),
		).toBe(true);
		expect(
			hasMemoryEntityGovernanceAuthority({
				authType: "user",
				userRole: "member",
				user: { sub: "member-1" } as never,
			}),
		).toBe(false);
		expect(
			hasMemoryEntityGovernanceAuthority({
				authType: "tedi",
				tediId: "cto",
				tediScopes: ["mcp:memory.admin"],
			}),
		).toBe(true);
		expect(
			hasMemoryEntityGovernanceAuthority({
				authType: "tedi",
				tediId: "researcher",
				tediScopes: ["mcp:memory.write"],
			}),
		).toBe(false);
		expect(
			hasMemoryEntityGovernanceAuthority({
				authType: "apikey",
				apiKey: {
					id: "key-1",
					organizationId: "org-1",
					name: "governor",
					scopes: ["platform:admin"],
				},
			}),
		).toBe(true);
	});
});

describe("memory entity review queue", () => {
	const ORG_1 = "00000000-0000-4000-8000-000000000001";
	const ORG_2 = "00000000-0000-4000-8000-000000000002";
	const ENTITY = "00000000-0000-4000-8000-0000000000e1";
	const MENTION = "00000000-0000-4000-8000-0000000000a1";
	const DECISION = "00000000-0000-4000-8000-0000000000d1";

	async function seed() {
		const db = createDbClient(createD1Facade(createMigratedSqlite()));
		for (const id of [ORG_1, ORG_2]) {
			await db.run(
				sql`INSERT INTO organizations(id, name, slug) VALUES (${id}, 'Org', ${id})`,
			);
		}
		const now = "2026-12-10T12:00:00.000Z";
		await createMemoryEntity(db, {
			id: ENTITY,
			organizationId: ORG_1,
			entityType: "organization",
			displayName: "Acme",
			now,
		});
		await recordMemoryEntityMention(db, {
			id: MENTION,
			organizationId: ORG_1,
			occurrenceKey: "doc:1:acme",
			surfaceForm: "Acme",
			proposedType: "organization",
			extractor: "fixture",
			extractorVersion: "1",
			confidence: 1,
			createdAt: now,
		});
		await resolution.proposeMemoryEntityResolution(db, {
			id: DECISION,
			organizationId: ORG_1,
			clientProposalKey: "acme",
			mentionId: MENTION,
			targetEntityId: ENTITY,
			confidence: 0.9,
			rationale: "Exact name",
			proposedBy: { type: "external_agent", id: "codex-1" },
			proposedAt: now,
		});
		return db;
	}

	const client = (
		db: BaseContext["db"],
		organizationId: string,
		scopes: string[],
	) =>
		createRouterClient(memoryEntitiesContractRouter, {
			context: {
				apiKey: { id: "key-1", name: "test", organizationId, scopes },
				authType: "apikey",
				organizationId,
				db,
				env: { ENVIRONMENT: "test" } as unknown as CloudflareEnv,
				headers: new Headers(),
				url: new URL("https://api.tedix.test/rpc/memoryEntities"),
			} as BaseContext,
		});

	it("returns a generic not-found error when governance rejects the organization", async () => {
		const db = await seed();
		const propose = vi
			.spyOn(resolution, "proposeMemoryEntityResolution")
			.mockRejectedValueOnce(
				new MemoryEntityGovernanceError(
					"wrong_org",
					"Target entity belongs to a different organization",
				),
			);
		try {
			await expect(
				client(db, ORG_2, ["mcp:memory.write"]).proposeResolution({
					decisionId: DECISION,
					clientProposalKey: DECISION,
					mentionId: MENTION,
					targetEntityId: ENTITY,
					confidence: 1,
					rationale: "Exact name",
				}),
			).rejects.toMatchObject({ code: "NOT_FOUND", message: "Not found" });
		} finally {
			propose.mockRestore();
		}
	});

	it("lets a governor list its tenant's proposals and review the returned id", async () => {
		const db = (await seed()) as BaseContext["db"];
		const admin = ["platform:admin", "mcp:memory.read", "mcp:memory.write"];

		await expect(
			client(db, ORG_1, ["mcp:memory.read"]).listResolutionProposals({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(await client(db, ORG_2, admin).listResolutionProposals({})).toEqual({
			proposals: [],
			nextCursor: null,
		});

		const page = await client(db, ORG_1, admin).listResolutionProposals({});
		expect(page.nextCursor).toBeNull();
		expect(page.proposals).toHaveLength(1);
		const [item] = page.proposals;
		expect(item).toMatchObject({
			decision: { id: DECISION, proposedById: "codex-1" },
			mention: { id: MENTION },
			candidateEntity: { id: ENTITY },
		});
		const reviewed = await client(db, ORG_1, admin).reviewResolution({
			decisionId: item!.decision.id,
			expectedDecisionVersion: item!.decision.version,
			outcome: "accept",
			reviewRationale: "Exact name in source",
			resolutionId: "00000000-0000-4000-8000-0000000000f1",
		});
		expect(reviewed.decision.status).toBe("accepted");
		expect(await client(db, ORG_1, admin).listResolutionProposals({})).toEqual({
			proposals: [],
			nextCursor: null,
		});
	});

	it("records a duplicate candidate as a merge proposal in both entities' histories", async () => {
		const db = await seed();
		const target = await createMemoryEntity(db, {
			id: "00000000-0000-4000-8000-0000000000e2",
			organizationId: ORG_1,
			entityType: "organization",
			displayName: "ACME",
			now: "2026-12-10T12:00:00.000Z",
		});
		const actor = client(db, ORG_1, ["mcp:memory.read", "mcp:memory.write"]);
		const { candidates } = await actor.listCandidates({
			surface: "Acme",
			entityType: "organization",
		});
		expect(candidates).toContainEqual({
			entity: target,
			matchedBy: "canonical",
			aliasId: null,
		});
		const decisionId = "00000000-0000-4000-8000-0000000000d2";
		const input = {
			operation: "merge_entities" as const,
			decisionId,
			clientProposalKey: decisionId,
			sourceEntityId: ENTITY,
			targetEntityId: target.id,
			rationale: "Exact name",
			confidence: 1,
		};
		const proposal = await actor.proposeResolution(input);
		expect(proposal).toMatchObject({
			id: decisionId,
			operation: "merge_entities",
			status: "proposed",
			mentionId: null,
		});
		await expect(actor.proposeResolution(input)).resolves.toEqual(proposal);
		for (const entityId of [ENTITY, target.id]) {
			await expect(
				actor.listEntityMergeHistory({ entityId }),
			).resolves.toMatchObject({
				proposals: [
					{
						decision: proposal,
						currentEntity: { id: ENTITY, status: "active" },
						candidateEntity: { id: target.id, status: "active" },
					},
				],
			});
		}
		await expect(
			client(db, ORG_2, ["mcp:memory.read"]).listEntityMergeHistory({
				entityId: ENTITY,
			}),
		).resolves.toEqual({ proposals: [], nextCursor: null });
	});
});
