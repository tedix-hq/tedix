import { and, asc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	capabilityLinks as d1CapabilityLinks,
	orgCapabilities as d1OrgCapabilities,
} from "../../schema/capabilities";
import { skillEntries as d1SkillEntries } from "../../schema/cognitive";
import { memoryDomains as d1MemoryDomains } from "../../schema/memory-facts";
import { tediExpertise as d1TediExpertise } from "../../schema/tedi-expertise";
import { tedis as d1Tedis } from "../../schema/tedis";
import { after, first, type EntityInput, type PageInput } from "./shared";

export async function listProjectionSkills(db: DbClient, input: PageInput) {
	const skillEntries = coreTable(db, d1SkillEntries);
	return db
		.select()
		.from(skillEntries)
		.where(
			and(
				eq(skillEntries.organizationId, input.organizationId),
				after(skillEntries.id, input.afterId),
			),
		)
		.orderBy(asc(skillEntries.id))
		.limit(input.limit);
}

export async function listProjectionExpertise(db: DbClient, input: PageInput) {
	const tediExpertise = coreTable(db, d1TediExpertise);
	const memoryDomains = coreTable(db, d1MemoryDomains);
	const tedis = coreTable(db, d1Tedis);
	return db
		.select({
			id: tediExpertise.id,
			tediId: tediExpertise.tediId,
			domainId: tediExpertise.domainId,
			level: tediExpertise.expertiseLevel,
			avgConfidence: tediExpertise.avgConfidence,
		})
		.from(tediExpertise)
		.innerJoin(tedis, eq(tedis.id, tediExpertise.tediId))
		.innerJoin(
			memoryDomains,
			and(
				eq(memoryDomains.id, tediExpertise.domainId),
				eq(memoryDomains.organizationId, tedis.organizationId),
			),
		)
		.where(
			and(
				eq(tedis.organizationId, input.organizationId),
				after(tediExpertise.id, input.afterId),
			),
		)
		.orderBy(asc(tediExpertise.id))
		.limit(input.limit);
}

export async function listProjectionCapabilities(
	db: DbClient,
	input: PageInput,
) {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	return db
		.select()
		.from(orgCapabilities)
		.where(
			and(
				eq(orgCapabilities.organizationId, input.organizationId),
				after(orgCapabilities.id, input.afterId),
			),
		)
		.orderBy(asc(orgCapabilities.id))
		.limit(input.limit);
}

export async function listProjectionCapabilityLinks(
	db: DbClient,
	input: PageInput,
) {
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
	return db
		.select()
		.from(capabilityLinks)
		.where(
			and(
				eq(capabilityLinks.organizationId, input.organizationId),
				after(capabilityLinks.id, input.afterId),
			),
		)
		.orderBy(asc(capabilityLinks.id))
		.limit(input.limit);
}

export function getProjectionSkill(db: DbClient, input: EntityInput) {
	const skillEntries = coreTable(db, d1SkillEntries);
	return first(
		db
			.select()
			.from(skillEntries)
			.where(
				and(
					eq(skillEntries.id, input.entityId),
					eq(skillEntries.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}

export function getProjectionCapability(db: DbClient, input: EntityInput) {
	const orgCapabilities = coreTable(db, d1OrgCapabilities);
	return first(
		db
			.select()
			.from(orgCapabilities)
			.where(
				and(
					eq(orgCapabilities.id, input.entityId),
					eq(orgCapabilities.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}

export function getProjectionCapabilityLink(db: DbClient, input: EntityInput) {
	const capabilityLinks = coreTable(db, d1CapabilityLinks);
	return first(
		db
			.select()
			.from(capabilityLinks)
			.where(
				and(
					eq(capabilityLinks.id, input.entityId),
					eq(capabilityLinks.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}

export function getProjectionExpertise(db: DbClient, input: EntityInput) {
	const tediExpertise = coreTable(db, d1TediExpertise);
	const memoryDomains = coreTable(db, d1MemoryDomains);
	const tedis = coreTable(db, d1Tedis);
	return first(
		db
			.select({
				tediId: tediExpertise.tediId,
				domainId: tediExpertise.domainId,
				level: tediExpertise.expertiseLevel,
				avgConfidence: tediExpertise.avgConfidence,
			})
			.from(tediExpertise)
			.innerJoin(tedis, eq(tedis.id, tediExpertise.tediId))
			.innerJoin(
				memoryDomains,
				and(
					eq(memoryDomains.id, tediExpertise.domainId),
					eq(memoryDomains.organizationId, tedis.organizationId),
				),
			)
			.where(
				and(
					eq(tediExpertise.id, input.entityId),
					eq(tedis.organizationId, input.organizationId),
				),
			)
			.limit(1),
	);
}
