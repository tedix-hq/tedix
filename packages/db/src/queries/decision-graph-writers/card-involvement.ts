import type { DecisionGraphNode } from "@tedix/api-contract/schemas/decision-graph";
import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import { memoryEntities } from "../../schema/memory-entities";
import { organizationMembers } from "../../schema/organization-members";
import { organizationSecrets } from "../../schema/organization-secrets";
import type { WorkInteraction } from "../../schema/work-interactions";
import type { WorkItem } from "../../schema/work-items";
import { jsonRecord, metadataIds } from "./edge-inputs";

function named(text: string, name: string | null) {
	if (!name?.trim()) return false;
	const escaped = name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return new RegExp(
		`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`,
		"iu",
	).test(text);
}

/** Matched people, systems and credentials per table per card. */
const CARD_NAME_MATCH_LIMIT = 50;
/**
 * Names are matched in JavaScript over a bounded, index-ordered window per
 * table instead of an `instr(<card text>, lower(name))` predicate, which read
 * every active row of the organization and bound the whole card text to each
 * of the three reads every card triggered. A window that fills up means the
 * organization outgrew name matching: the name arm is skipped and only the
 * metadata id list still identifies nodes.
 */
export const CARD_NAME_SCAN_LIMIT = 500;
/** Card subject, prompt and Work title bound the name-matching text. */
const CARD_NAME_MATCH_TEXT_LIMIT = 20_000;

/**
 * Union of the metadata id list and, while the candidate window did not
 * overflow, the window rows whose names appear in the card text — ordered by
 * id and capped at CARD_NAME_MATCH_LIMIT like the SQL it replaces.
 */
function cardNameCandidates<
	T extends { id: string | null; name: string | null },
>(window: T[], byIds: T[], text: string): (T & { id: string })[] {
	const merged = new Map<string, T & { id: string }>();
	for (const row of byIds)
		if (row.id) merged.set(row.id, row as T & { id: string });
	if (window.length <= CARD_NAME_SCAN_LIMIT)
		for (const row of window)
			if (row.id && !merged.has(row.id) && named(text, row.name))
				merged.set(row.id, row as T & { id: string });
	return [...merged.values()]
		.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
		.slice(0, CARD_NAME_MATCH_LIMIT);
}

export async function findCardInvolvement(
	db: DbQueryClient,
	card: Pick<WorkInteraction, "orgId" | "subject" | "prompt" | "metadata">,
	work: Pick<WorkItem, "metadata" | "title"> | void,
) {
	const metadata = { ...work?.metadata, ...card.metadata };
	const source = jsonRecord(metadata.source);
	const ids = [
		...new Set(
			[
				metadata.personId,
				metadata.entityId,
				metadata.systemId,
				metadata.credentialId,
				metadata.connectorId,
				source.personId,
				source.systemId,
				source.credentialId,
			].flatMap(metadataIds),
		),
	].slice(0, 50);
	const text = `${card.subject}\n${card.prompt}\n${work?.title ?? ""}`.slice(
		0,
		CARD_NAME_MATCH_TEXT_LIMIT,
	);
	// One sequential D1 round trip: a bounded, index-ordered candidate
	// window plus the metadata id list per table. The secrets reads select
	// metadata only, never encryptedValue or hint.
	const entities = coreTable(db, memoryEntities);
	const members = coreTable(db, organizationMembers);
	const secrets = coreTable(db, organizationSecrets);
	const [
		entityWindow,
		memberWindow,
		secretWindow,
		entitiesById,
		membersById,
		secretsById,
	] = await db.batch([
		db
			.select({
				id: entities.id,
				name: entities.displayName,
				type: entities.entityType,
			})
			.from(entities)
			.where(
				and(
					eq(entities.organizationId, card.orgId),
					eq(entities.status, "active"),
				),
			)
			.orderBy(entities.id)
			.limit(CARD_NAME_SCAN_LIMIT + 1),
		db
			.select({
				id: members.userId,
				name: members.name,
			})
			.from(members)
			.where(
				and(
					eq(members.organizationId, card.orgId),
					eq(members.status, "active"),
					isNotNull(members.userId),
				),
			)
			.orderBy(members.userId)
			.limit(CARD_NAME_SCAN_LIMIT + 1),
		db
			.select({ id: secrets.id, name: secrets.name })
			.from(secrets)
			.where(eq(secrets.organizationId, card.orgId))
			.orderBy(secrets.name)
			.limit(CARD_NAME_SCAN_LIMIT + 1),
		db
			.select({
				id: entities.id,
				name: entities.displayName,
				type: entities.entityType,
			})
			.from(entities)
			.where(
				and(
					eq(entities.organizationId, card.orgId),
					eq(entities.status, "active"),
					inArray(entities.id, ids),
				),
			)
			.orderBy(entities.id)
			.limit(CARD_NAME_MATCH_LIMIT),
		db
			.select({
				id: members.userId,
				name: members.name,
			})
			.from(members)
			.where(
				and(
					eq(members.organizationId, card.orgId),
					eq(members.status, "active"),
					inArray(members.userId, ids),
				),
			)
			.orderBy(members.userId)
			.limit(CARD_NAME_MATCH_LIMIT),
		db
			.select({ id: secrets.id, name: secrets.name })
			.from(secrets)
			.where(
				and(eq(secrets.organizationId, card.orgId), inArray(secrets.id, ids)),
			)
			.orderBy(secrets.id)
			.limit(CARD_NAME_MATCH_LIMIT),
	]);
	const involved: { node: DecisionGraphNode; name: string }[] = [];
	for (const entity of cardNameCandidates(entityWindow, entitiesById, text)) {
		const kind =
			entity.type === "person"
				? "person"
				: [
							"service",
							"tool",
							"api",
							"repository",
							"product",
							"domain",
					  ].includes(entity.type)
					? "system"
					: null;
		if (kind)
			involved.push({ node: { kind, id: entity.id }, name: entity.name });
	}
	for (const person of cardNameCandidates(memberWindow, membersById, text))
		involved.push({
			node: { kind: "person", id: person.id },
			name: person.name ?? "Person",
		});
	for (const credential of cardNameCandidates(secretWindow, secretsById, text))
		involved.push({
			node: { kind: "credential", id: credential.id },
			name: credential.name,
		});
	return involved.map(({ node, name }) => ({
		node,
		name,
		confidence: ids.includes(node.id) ? 1 : 0.9,
	}));
}
