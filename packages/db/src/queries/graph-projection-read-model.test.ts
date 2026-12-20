import { recordMemoryEntityMention } from "./memory-entity-mentions";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	afterAll,
	beforeAll,
	describe,
	expect,
	it,
	onTestFinished,
} from "vite-plus/test";
import { coreTable } from "../core-store/client";
import {
	proposeMemoryEntityResolution,
	reviewMemoryEntityResolutionProposal,
} from "./memory-entity-resolution";
import { capabilityLinks, orgCapabilities } from "../schema/capabilities";
import { knowledgeEntries, skillEntries } from "../schema/cognitive";
import { memoryEntities } from "../schema/memory-entities";
import { memoryDomains, memoryFacts } from "../schema/memory-facts";
import { memoryEdges } from "../schema/memory-edges";
import { tediExpertise } from "../schema/tedi-expertise";
import { projects } from "../schema/projects";
import { tediRationaleRecords } from "../schema/rationale-records";
import { tedis } from "../schema/tedis";
import { workItemSources } from "../schema/work-item-sources";
import { workItems } from "../schema/work-items";
import {
	getProjectionDecision,
	getProjectionDomain,
	getProjectionEdge,
	getProjectionFact,
	getProjectionKnowledgeEntry,
	getProjectionTedi,
	listProjectionDecisions,
	listProjectionEntities,
	listProjectionEntityResolutions,
	listProjectionKnowledgeEntries,
	listProjectionTedis,
} from "./graph-projection-read-model/entities";
import {
	getProjectionCapability,
	getProjectionCapabilityLink,
	getProjectionExpertise,
	getProjectionSkill,
	listProjectionCapabilities,
	listProjectionCapabilityLinks,
	listProjectionExpertise,
	listProjectionSkills,
} from "./graph-projection-read-model/skills";
import {
	listProjectionProjects,
	listProjectionWorkItems,
	listProjectionWorkItemSources,
} from "./graph-projection-read-model/work";

const NOW = "2026-10-22T08:00:00.000Z";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org-a', 'Org A', 'org-a'), ('org-b', 'Org B', 'org-b');
	`);
	const ids = ["03", "01", "04", "02"] as const;
	for (const id of ids) {
		const organizationId = id === "04" ? "org-b" : "org-a";
		await db.batch([
			db.insert(coreTable(db, tedis)).values({
				id,
				organizationId,
				name: `Worker ${id}`,
				slug: `worker-${id}`,
			}),
			db
				.insert(coreTable(db, memoryDomains))
				.values({ id, organizationId, name: `Domain ${id}` }),
			db.insert(coreTable(db, memoryFacts)).values({
				id,
				organizationId,
				content: `Fact ${id}`,
				factType: "technical",
			}),
			db.insert(coreTable(db, tediRationaleRecords)).values({
				id,
				orgId: organizationId,
				tediId: id,
				action: "inspect",
				rationale: "Fixture decision",
				createdAt: NOW,
			}),
			db.insert(coreTable(db, knowledgeEntries)).values({
				id,
				organizationId,
				title: `Knowledge ${id}`,
				content: "Fixture knowledge",
				entryType: "insight",
			}),
			db.insert(coreTable(db, skillEntries)).values({
				id,
				organizationId,
				title: `Skill ${id}`,
				content: "Fixture procedure",
			}),
			db.insert(coreTable(db, orgCapabilities)).values({
				id,
				organizationId,
				name: `Capability ${id}`,
				slug: `capability-${id}`,
				paceLayer: "record",
				createdAt: NOW,
			}),
			db.insert(coreTable(db, capabilityLinks)).values({
				id,
				organizationId,
				capabilityId: id,
				entityKind: "tedi",
				entityId: id,
				createdAt: NOW,
			}),
			db.insert(coreTable(db, memoryEntities)).values({
				id,
				organizationId,
				entityType: "concept",
				displayName: `Entity ${id}`,
				normalizedName: `entity-${id}`,
				createdAt: NOW,
				updatedAt: NOW,
			}),
			db.insert(coreTable(db, projects)).values({
				id,
				orgId: organizationId,
				key: `project-${id}`,
				name: `Project ${id}`,
				createdAt: NOW,
				updatedAt: NOW,
			}),
			db.insert(coreTable(db, workItems)).values({
				id,
				orgId: organizationId,
				title: `Work ${id}`,
				workKind: "coding",
				admissionSpecRevision: "r1",
				createdAt: NOW,
				accountableOwnerId: `owner-${id}`,
			}),
			db.insert(coreTable(db, workItemSources)).values({
				id,
				orgId: organizationId,
				provider: "fixture",
				externalId: `external-${id}`,
				projectId: id,
				workItemId: id,
				createdAt: NOW,
			}),
		]);
		await recordMemoryEntityMention(db, {
			id,
			organizationId,
			occurrenceKey: id,
			sourceFactId: id,
			surfaceForm: `Entity ${id}`,
			proposedType: "concept",
			extractor: "fixture",
			extractorVersion: "1",
			confidence: 0.8,
			createdAt: NOW,
		});
	}
	for (const id of ids) {
		const organizationId = id === "04" ? "org-b" : "org-a";
		const linkedId = id === "01" ? "03" : id === "03" ? "01" : id;
		await db.insert(coreTable(db, tediExpertise)).values({
			id,
			tediId: linkedId,
			domainId: id === "04" ? "04" : "02",
			expertiseLevel: "expert",
			avgConfidence: 0.75,
		});
		const decisionId = `decision-${id}`;
		await proposeMemoryEntityResolution(db, {
			id: decisionId,
			organizationId,
			mentionId: linkedId,
			targetEntityId: id,
			clientProposalKey: decisionId,
			confidence: 0.8,
			rationale: "Fixture entity match",
			proposedBy: { type: "external_agent", id: "fixture" },
			proposedAt: NOW,
		});
		await reviewMemoryEntityResolutionProposal(db, {
			organizationId,
			decisionId,
			expectedDecisionVersion: 0,
			outcome: "accept",
			reviewer: { type: "user", id: "reviewer" },
			reviewRationale: "Fixture checked",
			reviewedAt: NOW,
			resolutionId: id,
		});
	}
	await db.insert(coreTable(db, memoryEdges)).values(
		["01", "03"].map((id) => ({
			id,
			sourceFactId: id,
			targetFactId: "02",
			relationType: "related_to" as const,
			context: `Edge ${id}`,
			strength: 0.7,
		})),
	);
	// These two historical defects deliberately bypass insert guards so the
	// projection reader has to refuse both a missing and a foreign endpoint.
	await engine.exec(`
		SET session_replication_role = replica;
		INSERT INTO memory_edges (id, source_fact_id, target_fact_id, relation_type, context, strength)
			VALUES ('02', '02', 'missing', 'related_to', 'Edge 02', 0.7),
				('04', '04', '01', 'related_to', 'Edge 04', 0.7);
		SET session_replication_role = origin;
	`);

	return { db, engine, close };
}

const readers = [
	["tedis", listProjectionTedis],
	["decisions", listProjectionDecisions],
	["knowledge", listProjectionKnowledgeEntries],
	["skills", listProjectionSkills],
	["expertise", listProjectionExpertise],
	["capabilities", listProjectionCapabilities],
	["capability links", listProjectionCapabilityLinks],
	["entities", listProjectionEntities],
	["entity resolutions", listProjectionEntityResolutions],
	["projects", listProjectionProjects],
	["Work items", listProjectionWorkItems],
	["Work sources", listProjectionWorkItemSources],
] as const;
const getters = [
	["fact", getProjectionFact],
	["domain", getProjectionDomain],
	["tedi", getProjectionTedi],
	["decision", getProjectionDecision],
	["knowledge", getProjectionKnowledgeEntry],
	["skill", getProjectionSkill],
	["capability", getProjectionCapability],
	["capability link", getProjectionCapabilityLink],
	[
		"expertise",
		getProjectionExpertise,
		{ tediId: "03", domainId: "02", level: "expert", avgConfidence: 0.75 },
	],
	[
		"edge",
		getProjectionEdge,
		{
			id: "01",
			sourceFactId: "01",
			targetFactId: "02",
			organizationId: "org-a",
		},
	],
] as const;

describe("graph projection read model", () => {
	let db: Awaited<ReturnType<typeof fixture>>["db"];
	let close: (() => Promise<void>) | undefined;
	beforeAll(async () => {
		({ db, close } = await fixture());
	});

	afterAll(async () => {
		await close?.();
	});

	it.each(readers)(
		"pages %s in stable ID order without gaps, repeats or another tenant",
		async (_name, read) => {
			const input = { organizationId: "org-a", limit: 2 };
			const first = await read(db, input);
			expect(first.map((row) => row.id)).toEqual(["01", "02"]);
			const second = await read(db, { ...input, afterId: first[1]!.id });
			expect(second.map((row) => row.id)).toEqual(["03"]);
			expect(await read(db, { ...input, afterId: "03" })).toEqual([]);
			expect(
				(await read(db, { ...input, organizationId: "org-b" })).map(
					(row) => row.id,
				),
			).toEqual(["04"]);
		},
	);

	it.each(getters)(
		"gets a %s only within its organization, returning null for absent or foreign IDs",
		async (_name, get, expected?: object) => {
			expect(
				await get(db, { organizationId: "org-a", entityId: "01" }),
			).toMatchObject(expected ?? { id: "01" });
			expect(
				await get(db, { organizationId: "org-b", entityId: "01" }),
			).toBeNull();
			expect(
				await get(db, { organizationId: "org-a", entityId: "missing" }),
			).toBeNull();
		},
	);

	it("requires both edge endpoints to belong to the requested organization", async () => {
		expect(
			await getProjectionEdge(db, { organizationId: "org-b", entityId: "04" }),
		).toBeNull();
		expect(
			await getProjectionEdge(db, { organizationId: "org-a", entityId: "04" }),
		).toBeNull();
		expect(
			await getProjectionEdge(db, { organizationId: "org-a", entityId: "02" }),
		).toBeNull();
	});

	it("excludes unresolved and cross-tenant mentions from resolution projection", async () => {
		const { db, engine, close } = await fixture();
		onTestFinished(close);
		await engine.exec(`SET session_replication_role = replica;
			UPDATE memory_entity_resolutions
			SET entity_id = NULL, resolution_kind = 'unresolved' WHERE id = '01';
			UPDATE memory_entity_mentions SET organization_id = 'org-b' WHERE id = '02';
			SET session_replication_role = origin;`);
		expect(
			await listProjectionEntityResolutions(db, {
				organizationId: "org-a",
				limit: 10,
			}),
		).toEqual([
			expect.objectContaining({
				id: "03",
				organizationId: "org-a",
				mentionId: "01",
				entityId: "03",
				sourceFactId: "01",
				confidence: 0.8,
			}),
		]);
	});

	it("projects the accountable Work owner as the assignee", async () => {
		const [work] = await listProjectionWorkItems(db, {
			organizationId: "org-a",
			limit: 1,
		});
		expect(work?.assigneeTediId).toBe("owner-01");
	});
});
