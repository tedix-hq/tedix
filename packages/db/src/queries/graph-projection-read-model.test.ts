import { beforeAll, describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { capabilityLinks, orgCapabilities } from "../schema/capabilities";
import { knowledgeEntries, skillEntries } from "../schema/cognitive";
import {
	memoryEntities,
	memoryEntityMentions,
	memoryEntityResolutions,
} from "../schema/memory-entities";
import { memoryDomains, memoryFacts } from "../schema/memory-facts";
import { memoryEdges } from "../schema/memory-edges";
import { tediExpertise } from "../schema/tedi-expertise";
import { projects } from "../schema/projects";
import { tediRationaleRecords } from "../schema/rationale-records";
import { tedis } from "../schema/tedis";
import { workItemSources } from "../schema/work-item-sources";
import { workItems } from "../schema/work-items";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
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
	// Deliberately malformed cross-tenant links below exercise defensive joins,
	// so the guards that would refuse them are dropped.
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(`DROP TRIGGER tedi_expertise_same_org_insert;
		DROP TRIGGER memory_edges_same_org_insert;
		DROP TRIGGER memory_entity_mentions_no_update;
		DROP TRIGGER memory_entity_resolutions_update_guard;
		DROP TRIGGER capability_links_same_org_insert;
		DROP TRIGGER memory_entity_resolution_acceptance_guard;`);
	// The D1 facade checks for duplicate output names whenever a read is prepared.
	const db = createDbClient(createD1Facade(sqlite));
	const edgeTargets: Partial<Record<string, string>> = {
		"02": "missing",
		"04": "01",
	};
	for (const id of ["03", "01", "04", "02"]) {
		const organizationId = id === "04" ? "org-b" : "org-a";
		const linkedId = id === "01" ? "03" : id === "03" ? "01" : id;
		await db.batch([
			db.insert(tedis).values({
				id,
				organizationId,
				name: `Worker ${id}`,
				slug: `worker-${id}`,
			}),
			db
				.insert(memoryDomains)
				.values({ id, organizationId, name: `Domain ${id}` }),
			db.insert(memoryFacts).values({
				id,
				organizationId,
				content: `Fact ${id}`,
				factType: "technical",
			}),
			db.insert(tediRationaleRecords).values({
				id,
				orgId: organizationId,
				tediId: id,
				action: "inspect",
				rationale: "Fixture decision",
				createdAt: NOW,
			}),
			db.insert(knowledgeEntries).values({
				id,
				organizationId,
				title: `Knowledge ${id}`,
				content: "Fixture knowledge",
				entryType: "insight",
			}),
			db.insert(skillEntries).values({
				id,
				organizationId,
				title: `Skill ${id}`,
				content: "Fixture procedure",
			}),
			db.insert(tediExpertise).values({
				id,
				tediId: linkedId,
				domainId: id === "04" ? "04" : "02",
				expertiseLevel: "expert",
				avgConfidence: 0.75,
			}),
			db.insert(orgCapabilities).values({
				id,
				organizationId,
				name: `Capability ${id}`,
				slug: `capability-${id}`,
				paceLayer: "record",
				createdAt: NOW,
			}),
			db.insert(capabilityLinks).values({
				id,
				organizationId,
				capabilityId: id,
				entityKind: "tedi",
				entityId: id,
				createdAt: NOW,
			}),
			db.insert(memoryEntities).values({
				id,
				organizationId,
				entityType: "concept",
				displayName: `Entity ${id}`,
				normalizedName: `entity-${id}`,
				createdAt: NOW,
				updatedAt: NOW,
			}),
			db.insert(memoryEntityMentions).values({
				id,
				organizationId,
				occurrenceKey: id,
				sourceFactId: id,
				surfaceForm: `Entity ${id}`,
				normalizedForm: `entity-${id}`,
				proposedType: "concept",
				extractor: "fixture",
				extractorVersion: "1",
				confidence: 0.8,
				createdAt: NOW,
			}),
			db.insert(memoryEntityResolutions).values({
				id,
				organizationId,
				mentionId: linkedId,
				entityId: id,
				decisionId: `decision-${id}`,
				resolutionKind: "linked",
				confidence: 0.8,
				validFrom: NOW,
				createdAt: NOW,
			}),
			db.insert(memoryEdges).values({
				id,
				sourceFactId: id,
				targetFactId: edgeTargets[id] ?? "02",
				relationType: "related_to",
				context: `Edge ${id}`,
				strength: 0.7,
			}),
			db.insert(projects).values({
				id,
				orgId: organizationId,
				key: `project-${id}`,
				name: `Project ${id}`,
				createdAt: NOW,
			}),
			db.insert(workItems).values({
				id,
				orgId: organizationId,
				title: `Work ${id}`,
				workKind: "coding",
				admissionSpecRevision: "r1",
				createdAt: NOW,
				accountableOwnerId: `owner-${id}`,
			}),
			db.insert(workItemSources).values({
				id,
				orgId: organizationId,
				provider: "fixture",
				externalId: `external-${id}`,
				projectId: id,
				workItemId: id,
				createdAt: NOW,
			}),
		]);
	}
	return { db, sqlite };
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
	let db: ReturnType<typeof createDbClient>;
	beforeAll(async () => {
		({ db } = await fixture());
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
		const { db, sqlite } = await fixture();
		sqlite.exec(`UPDATE memory_entity_resolutions
			SET entity_id = NULL, resolution_kind = 'unresolved' WHERE id = '01';
			UPDATE memory_entity_mentions SET organization_id = 'org-b' WHERE id = '02';`);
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
