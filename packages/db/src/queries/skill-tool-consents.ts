import { and, desc, eq, isNull } from "drizzle-orm";
import type { DbClient } from "../client";
import { skillToolConsents } from "../schema-pg/tables/mcp";
import { buildInsertAuditEventStatement } from "./audit/write";

type Consent = typeof skillToolConsents.$inferInsert;

export async function insertSkillToolConsent(db: DbClient, consent: Consent) {
	const audit = buildInsertAuditEventStatement(db, {
		organizationId: consent.organizationId,
		actorId: consent.consentedBy,
		actorType: "user",
		action: "skill.tool_consent.issued",
		resourceType: "skill",
		resourceId: consent.skillId,
		metadata: {
			consentId: consent.id,
			skillRevision: consent.skillRevision,
			tediId: consent.tediId,
			workflowSha256: consent.workflowSha256,
			appSlug: consent.appSlug,
			toolId: consent.toolId,
			expiresAt: consent.expiresAt,
		},
	});
	const [rows] = await db.batch([
		db.insert(skillToolConsents).values(consent).returning(),
		audit.statement,
	]);
	if (!rows[0]) throw new Error("Skill tool consent was not recorded");
	return rows[0];
}

export async function listSkillToolConsents(
	db: DbClient,
	organizationId: string,
	skillId: string,
) {
	return db
		.select()
		.from(skillToolConsents)
		.where(
			and(
				eq(skillToolConsents.organizationId, organizationId),
				eq(skillToolConsents.skillId, skillId),
			),
		)
		.orderBy(desc(skillToolConsents.consentedAt), desc(skillToolConsents.id))
		.limit(100);
}

export async function readLatestSkillToolConsent(
	db: DbClient,
	scope: Pick<
		Consent,
		"organizationId" | "skillId" | "tediId" | "appSlug" | "toolId"
	>,
) {
	const [row] = await db
		.select()
		.from(skillToolConsents)
		.where(
			and(
				eq(skillToolConsents.organizationId, scope.organizationId),
				eq(skillToolConsents.skillId, scope.skillId),
				eq(skillToolConsents.tediId, scope.tediId),
				eq(skillToolConsents.appSlug, scope.appSlug),
				eq(skillToolConsents.toolId, scope.toolId),
			),
		)
		.orderBy(desc(skillToolConsents.consentedAt), desc(skillToolConsents.id))
		.limit(1);
	// A newer decision shadows older ones even if it is revoked or expired.
	return row;
}

export async function revokeSkillToolConsent(
	db: DbClient,
	organizationId: string,
	id: string,
	userId: string,
) {
	const target = and(
		eq(skillToolConsents.organizationId, organizationId),
		eq(skillToolConsents.id, id),
	);
	const [consent] = await db
		.select()
		.from(skillToolConsents)
		.where(target)
		.limit(1);
	if (!consent || consent.revokedAt) return consent;
	const audit = buildInsertAuditEventStatement(db, {
		id: `skill-tool-consent-revoked:${id}`,
		ignoreDuplicates: true,
		organizationId,
		actorId: userId,
		actorType: "user",
		action: "skill.tool_consent.revoked",
		resourceType: "skill",
		resourceId: consent.skillId,
		metadata: {
			consentId: id,
			skillRevision: consent.skillRevision,
			appSlug: consent.appSlug,
			toolId: consent.toolId,
		},
	});
	const [rows] = await db.batch([
		db
			.update(skillToolConsents)
			.set({ revokedAt: new Date().toISOString() })
			.where(and(target, isNull(skillToolConsents.revokedAt)))
			.returning(),
		audit.statement,
	]);
	if (rows[0]) return rows[0];
	const [revoked] = await db
		.select()
		.from(skillToolConsents)
		.where(target)
		.limit(1);
	return revoked;
}
