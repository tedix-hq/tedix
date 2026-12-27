/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import { SearchResultSchema } from "@tedix/api-contract/schemas/memory-graph";
import type { TenantStore } from "../../tenant-store/store";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { memoryStoreName } from "../../tenant-store/memory-owner";
import type { executeOwnerProjection } from "./owner-projection";
import {
	queryOwnedMemory,
	type MemoryOperation,
	type MemoryQuery,
} from "./tenant-rpc";

const namespace = (
	env as unknown as { TENANT_STORE: DurableObjectNamespace<TenantStore> }
).TENANT_STORE;
const config = { plane: "do-local-sqlite", namespace, env } as const;
const now = "2026-11-06T12:00:00.000Z";
let counter = 0;
function fixture(label: string) {
	const organizationId = `fictional-memory-${label}-${++counter}`;
	const owner = {
		kind: "workspace",
		organizationId,
		workspaceId: "workspace-a",
	} as const;
	const access = {
		organizationId,
		principalId: "principal-a",
		workspaceIds: [owner.workspaceId],
	};
	const query = <K extends MemoryOperation>(request: MemoryQuery<K>) =>
		queryOwnedMemory(config, owner, access, request);
	return { owner, access, query };
}
async function failure(call: () => Promise<unknown>): Promise<string> {
	try {
		await call();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	throw new Error("expected RPC rejection");
}

function fact(id: string) {
	return {
		id,
		content: "Cobalt migration uses workspace stores",
		factType: "technical",
		visibility: "org",
		reviewStatus: "confirmed",
		memoryScope: "org",
		usePolicy: "can_use_as_evidence",
		tediId: "tedi-a",
		validFrom: "2026-11-05T10:00:00.000Z",
		createdAt: "2026-11-05T10:00:00.000Z",
	} as const;
}

describe("memory TenantStore RPC in workerd", () => {
	it("isolates owner stores and rejects unauthorized reads and writes", async () => {
		const { owner: workspace, access, query } = fixture("owners");
		const { organizationId, principalId } = access;
		const organization = { kind: "organization", organizationId } as const;
		const otherWorkspace = { ...workspace, workspaceId: "workspace-b" };
		const personal = {
			kind: "personal",
			organizationId,
			principalId,
		} as const;
		const withoutWorkspace = { ...access, workspaceIds: [] };
		const owners = [
			{
				owner: organization,
				access: withoutWorkspace,
				content: "Org decision",
			},
			{
				owner: personal,
				access: withoutWorkspace,
				content: "Personal decision",
			},
			{ owner: workspace, access, content: "Workspace A decision" },
			{
				owner: otherWorkspace,
				access: { ...access, workspaceIds: [otherWorkspace.workspaceId] },
				content: "Workspace B decision",
			},
		];
		const getFact = {
			operation: "getFact",
			input: { factId: "same-id" },
		} as const;
		for (const entry of owners) {
			await queryOwnedMemory(config, entry.owner, entry.access, {
				operation: "createFact",
				input: { ...fact("same-id"), content: entry.content },
			});
		}
		for (const request of [
			getFact,
			{
				operation: "updateFact",
				input: { ...getFact.input, updates: { content: "unauthorized" } },
			},
		] as const) {
			await expect(
				queryOwnedMemory(config, workspace, withoutWorkspace, request),
			).rejects.toThrow("requires workspace access");
			await expect(
				queryOwnedMemory(
					config,
					personal,
					{ ...access, principalId: "principal-b" },
					request,
				),
			).rejects.toThrow("another principal");
			await expect(
				queryOwnedMemory(
					config,
					organization,
					{ ...access, organizationId: "fictional-foreign" },
					request,
				),
			).rejects.toThrow("authenticated organization");
		}
		for (const entry of owners) {
			const stored = await queryOwnedMemory(
				config,
				entry.owner,
				entry.access,
				getFact,
			);
			expect(stored?.content).toBe(entry.content);
		}
		const stub = durableObjectStubByName(
			namespace,
			env,
			memoryStoreName(workspace),
		);
		expect(
			await failure(() => stub.ownedMemory(otherWorkspace, getFact)),
		).toContain("does not match this object");
		expect(
			await failure(() =>
				stub.memory(
					{ organizationId, workspaceId: otherWorkspace.workspaceId },
					getFact,
				),
			),
		).toContain("scope does not match this object");
		await expect(
			query({
				operation: "updateFact",
				input: {
					...getFact.input,
					updates: { organizationId: "fictional-foreign" },
				},
			}),
		).rejects.toThrow("organization cannot change");
	});

	it("replays an unacknowledged graph prefix and reads the same edge from the rebuild source", async () => {
		const organizationId = "fictional-owner-graph";
		const owner = { kind: "organization", organizationId } as const;
		const access = {
			organizationId,
			principalId: "operator",
			workspaceIds: [],
		};
		const source = await queryOwnedMemory(config, owner, access, {
			operation: "createFact",
			input: {
				...fact("source"),
				visibility: "private",
				source: "doc://provenance",
				sourceHash: "source-hash",
			},
		});
		await queryOwnedMemory(config, owner, access, {
			operation: "createFact",
			input: fact("target"),
		});
		const stub = durableObjectStubByName(
			namespace,
			env,
			memoryStoreName(owner),
		);
		await runInDurableObject(stub, async (_instance, { storage }) => {
			const edge =
				"INSERT INTO memory_edges (id,source_fact_id,target_fact_id,relation_type,context) VALUES (?,?,?,?,?)";
			expect(() =>
				storage.transactionSync(() => {
					storage.sql.exec(
						edge,
						"aborted",
						"source",
						"target",
						"related_to",
						"rollback",
					);
					throw new Error("rollback");
				}),
			).toThrow("rollback");
			storage.sql.exec(
				edge,
				"edge",
				"source",
				"target",
				"related_to",
				"evidence",
			);
		});
		const acquire = (token: string) =>
			stub.ownedMemoryProjection(owner, { kind: "acquire", token });
		const batch = (token: string) =>
			stub.ownedMemoryProjection(owner, { kind: "batch", token });
		expect(await acquire("interrupted")).toBe(true);
		const first = (await batch("interrupted")) as Extract<
			Awaited<ReturnType<typeof executeOwnerProjection>>,
			{ changes: unknown }
		>;
		expect(first.cursor).toBe(0);
		expect(first.changes.map((change) => change.event.entityId)).toEqual([
			"source",
			"target",
			"edge",
		]);
		const change = first.changes.find((row) => row.kind === "edge");
		const rebuilt = await stub.ownedMemoryProjection(owner, { kind: "edges" });
		expect(rebuilt).toHaveProperty("rows", [change?.row]);
		expect(change?.facts).toContainEqual(source);
		expect(await acquire("retry")).toBe(false);
		// Expire the original lease as if the consumer died before delivery.
		await runInDurableObject(stub, async (_instance, { storage }) => {
			storage.sql.exec(
				"UPDATE graph_projection_consumers SET lease_until = '2000-01-01'",
			);
		});
		expect(await acquire("retry")).toBe(true);
		expect(await batch("retry")).toEqual(first);
		const checkpoint = (token: string) =>
			stub.ownedMemoryProjection(owner, {
				kind: "checkpoint",
				token,
				from: first.cursor,
				through: first.through,
			});
		expect(await checkpoint("interrupted")).toBe(false);
		expect(await checkpoint("retry")).toBe(true);
		expect(await batch("retry")).toEqual({
			cursor: first.through,
			through: first.through,
			changes: [],
		});
	});

	it("migrates from empty and preserves ordinary, exact-topic, date-cued recall and the public schema", async () => {
		const { query } = fixture("recall");
		await query({
			operation: "createFact",
			input: {
				...fact("match"),
				visibility: "private",
				topicKey: "storage/cobalt",
				sourceHash: "cobalt-hash",
			},
		});
		await query({
			operation: "createFact",
			input: {
				...fact("older"),
				content: "Previous calendar event",
				validFrom: "2026-10-01T10:00:00.000Z",
			},
		});
		for (const [id, extra] of [
			["private", { visibility: "private", tediId: "other" }],
			["archived", { archivedAt: now }],
			["rejected", { reviewStatus: "rejected" }],
			["held", { metadata: { learningFeed: { evidence: { state: "held" } } } }],
		] as const)
			await query({
				operation: "createFact",
				input: { ...fact(id), ...extra },
			});
		const candidates = await query({
			operation: "lexicalRecall",
			input: { query: "cobalt workspace", now, tediId: "tedi-a" },
		});
		expect(candidates.map((row) => row.factId)).toEqual(["match"]);
		const hydrated = await query({
			operation: "hydrateRecall",
			input: {
				factIds: ["match", "private", "archived", "rejected", "held"],
				now,
				tediId: "tedi-a",
			},
		});
		expect(hydrated.map((row) => row.id)).toEqual(["match"]);
		expect(
			SearchResultSchema.parse({
				factId: candidates[0]!.factId,
				score: candidates[0]!.score,
				fact: hydrated[0],
			}).fact,
		).toMatchObject({ visibility: "private" });
		expect(
			(
				await query({
					operation: "topicFacts",
					input: { topicKey: "storage/cobalt" },
				})
			).map((row) => row.id),
		).toEqual(["match"]);
		expect(
			(
				await query({
					operation: "sourceFact",
					input: { sourceHash: "cobalt-hash" },
				})
			)?.id,
		).toBe("match");
		expect(
			(
				await query({
					operation: "temporalRecall",
					input: { query: "on 2026-10-01", now },
				})
			).map((row) => row.factId),
		).toEqual(["older"]);
		await query({
			operation: "recordRecallAccess",
			input: { factIds: ["match"] },
		});
		expect(
			(await query({ operation: "getFact", input: { factId: "match" } }))
				?.accessCount,
		).toBe(1);
	});

	it("keeps reviewed entity links, graph recall and FTS entity-name updates", async () => {
		const { query, owner } = fixture("entity");
		const domain = await query({
			operation: "domain",
			input: { name: "migration" },
		});
		await query({
			operation: "createFact",
			input: {
				...fact("seed"),
				domainId: domain.id,
				content: "Refinery planning",
			},
		});
		await query({
			operation: "createFact",
			input: {
				...fact("hop"),
				domainId: domain.id,
				content: "Delivery deadline",
			},
		});
		await query({
			operation: "createEntity",
			input: {
				id: "entity",
				entityType: "concept",
				displayName: " Cobalt Migration ",
				now,
			},
		});
		await query({
			operation: "recordMention",
			input: {
				id: "mention",
				occurrenceKey: "seed:1",
				sourceFactId: "seed",
				surfaceForm: "Cobalt",
				proposedType: "concept",
				extractor: "fixture",
				extractorVersion: "1",
				confidence: 0.9,
				createdAt: now,
			},
		});
		await query({
			operation: "proposeResolution",
			input: {
				id: "decision",
				clientProposalKey: "proposal",
				mentionId: "mention",
				targetEntityId: "entity",
				confidence: 0.9,
				rationale: "Exact source",
				proposedBy: { type: "external_agent", id: "fictional-proposer" },
				proposedAt: now,
			},
		});
		// An unreviewed proposal cannot affect recall.
		expect(
			await query({
				operation: "graphRecall",
				input: { query: "Cobalt Migration", now },
			}),
		).toEqual([]);
		await query({
			operation: "reviewResolution",
			input: {
				decisionId: "decision",
				expectedDecisionVersion: 0,
				outcome: "accept",
				reviewer: { type: "user", id: "fictional-reviewer" },
				reviewRationale: "Confirmed fixture",
				resolutionId: "resolution",
				reviewedAt: now,
			},
		});
		const selected = await query({ operation: "autoLinkFacts", input: {} });
		const stub = durableObjectStubByName(
			namespace,
			env,
			memoryStoreName(owner),
		);
		await runInDurableObject(stub, async (_instance, { storage }) => {
			storage.sql.exec(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<20)
				INSERT INTO memory_facts (id, organization_id, content, fact_type, archived_at)
				SELECT 'archived-' || i, ?, 'Old delivery note', 'technical', '2026-11-05' FROM n`,
				owner.organizationId,
			);
			storage.sql.exec(
				`INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type)
				SELECT id, id, 'seed', 'related_to' FROM memory_facts WHERE archived_at IS NOT NULL`,
			);
		});
		expect(
			await query({
				operation: "createAutoLink",
				input: {
					selection: {},
					edge: {
						id: "edge",
						source: selected.find((row) => row.id === "seed")!,
						target: selected.find((row) => row.id === "hop")!,
						relationType: "related_to",
						context: "same topic",
					},
				},
			}),
		).toBe(true);
		expect(
			(
				await query({
					operation: "graphRecall",
					input: { query: "Cobalt Migration", now },
				})
			)
				.map((row) => row.factId)
				.sort(),
		).toEqual(["hop", "seed"]);
		expect(
			(
				await query({
					operation: "lexicalRecall",
					input: { query: "Cobalt", now },
				})
			).map((row) => row.factId),
		).toEqual(["seed"]);
	});

	it("synchronizes citation and FTS projections and audits the workspace", async () => {
		const { query } = fixture("projections");
		await query({ operation: "createFact", input: fact("source") });
		await query({
			operation: "createFact",
			input: {
				...fact("summary"),
				source: "consolidation://observation",
				metadata: {
					consolidation: { evidence: { sources: [{ id: "source" }] } },
				},
			},
		});
		expect(
			await query({
				operation: "citationDependents",
				input: { factIds: ["source"] },
			}),
		).toEqual(["summary"]);
		await query({
			operation: "updateFact",
			input: {
				factId: "summary",
				updates: { content: "Amber harbour", metadata: {} },
			},
		});
		expect(
			await query({
				operation: "citationDependents",
				input: { factIds: ["source"] },
			}),
		).toEqual([]);
		expect(
			(
				await query({
					operation: "lexicalRecall",
					input: { query: "Amber", now },
				})
			).map((row) => row.factId),
		).toEqual(["summary"]);
		const audit = await query({
			operation: "audit",
			input: { tediId: "tedi-a", filters: { scope: "org" } },
		});
		expect(audit.facts.map((row) => row.id).sort()).toEqual([
			"source",
			"summary",
		]);
	});

	it("serves health, expertise, curiosity and optimization state without platform tables", async () => {
		const { query } = fixture("state");
		const domain = await query({
			operation: "domain",
			input: { name: "migration" },
		});
		await query({
			operation: "createFact",
			input: { ...fact("expertise"), domainId: domain.id },
		});
		const expertiseInput = { tediId: "tedi-a", domainId: domain.id };
		await query({ operation: "recalculateExpertise", input: expertiseInput });
		const expertise = await query({
			operation: "expertise",
			input: expertiseInput,
		});
		expect(expertise).toEqual([
			expect.objectContaining({ domainName: "migration", factCount: 1 }),
		]);
		await query({
			operation: "createCuriosity",
			input: {
				id: "curiosity",
				tediId: "tedi-a",
				topic: "Stores",
				domain: "migration",
				reason: "Inspect parity",
				source: "gap_detection",
			},
		});
		expect(
			(await query({ operation: "curiosity", input: {} })).map((row) => row.id),
		).toEqual(["curiosity"]);
		await query({
			operation: "createOptimizationSignal",
			input: {
				id: "signal",
				tediId: "tedi-a",
				type: "compiled_pattern",
				source: "self_detected",
				domain: "migration",
				evidence: ["fictional evidence"],
				suggestedAction: "Inspect workspace stores",
			},
		});
		expect(
			(await query({ operation: "optimizationSignals", input: {} })).map(
				(row) => row.id,
			),
		).toEqual(["signal"]);
		expect(
			(await query({ operation: "health", input: {} })).curiosityQueue.queued,
		).toBe(1);
	});
});
