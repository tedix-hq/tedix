import { and, desc, eq, isNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	type OrganizationPurposeCharter,
	organizationPurposeCharters as d1OrganizationPurposeCharters,
} from "../../schema/organization-purpose";
import { tediObjectives as d1TediObjectives } from "../../schema/tedi-objectives";

export interface CreatePurposeCharterRevisionParams {
	id: string;
	orgId: string;
	purpose: string;
	principles?: string[];
	strategicTheses?: string[];
	nonGoals?: string[];
	evidenceRefs?: string[];
	reviewCadenceDays?: number;
	revisionReason: string;
	createdByUserId?: string | null;
	createdAt: string;
}

export async function getActivePurposeCharter(
	db: DbQueryClient,
	orgId: string,
): Promise<OrganizationPurposeCharter | undefined> {
	const organizationPurposeCharters = coreTable(
		db,
		d1OrganizationPurposeCharters,
	);
	const rows = await db
		.select()
		.from(organizationPurposeCharters)
		.where(
			and(
				eq(organizationPurposeCharters.orgId, orgId),
				eq(organizationPurposeCharters.status, "active"),
			),
		)
		.limit(1);
	return rows[0];
}

export async function getPurposeCharterById(
	db: DbQueryClient,
	id: string,
	orgId: string,
): Promise<OrganizationPurposeCharter | undefined> {
	const organizationPurposeCharters = coreTable(
		db,
		d1OrganizationPurposeCharters,
	);
	const rows = await db
		.select()
		.from(organizationPurposeCharters)
		.where(
			and(
				eq(organizationPurposeCharters.id, id),
				eq(organizationPurposeCharters.orgId, orgId),
			),
		)
		.limit(1);
	return rows[0];
}

export async function listPurposeCharterRevisions(
	db: DbQueryClient,
	orgId: string,
	limit = 20,
): Promise<OrganizationPurposeCharter[]> {
	const organizationPurposeCharters = coreTable(
		db,
		d1OrganizationPurposeCharters,
	);
	return db
		.select()
		.from(organizationPurposeCharters)
		.where(eq(organizationPurposeCharters.orgId, orgId))
		.orderBy(desc(organizationPurposeCharters.version))
		.limit(Math.min(Math.max(limit, 1), 100));
}

/**
 * Activate a new immutable revision and supersede the old one in one batch.
 * Unique (org,version) and the partial one-active-per-org index fence races.
 */
export async function createPurposeCharterRevision(
	db: DbQueryClient,
	data: CreatePurposeCharterRevisionParams,
): Promise<OrganizationPurposeCharter> {
	const organizationPurposeCharters = coreTable(
		db,
		d1OrganizationPurposeCharters,
	);
	const tediObjectives = coreTable(db, d1TediObjectives);
	const [current, versionRows] = await Promise.all([
		getActivePurposeCharter(db, data.orgId),
		db
			.select({
				maxVersion: sql<number>`coalesce(max(${organizationPurposeCharters.version}), 0)`,
			})
			.from(organizationPurposeCharters)
			.where(eq(organizationPurposeCharters.orgId, data.orgId)),
	]);
	const version = Number(versionRows[0]?.maxVersion ?? 0) + 1;
	const insert = db.insert(organizationPurposeCharters).values({
		id: data.id,
		orgId: data.orgId,
		version,
		status: "active",
		purpose: data.purpose.trim(),
		principles: data.principles ?? [],
		strategicTheses: data.strategicTheses ?? [],
		nonGoals: data.nonGoals ?? [],
		evidenceRefs: data.evidenceRefs ?? [],
		reviewCadenceDays: data.reviewCadenceDays ?? 30,
		revisionReason: data.revisionReason.trim(),
		createdByUserId: data.createdByUserId ?? null,
		createdAt: data.createdAt,
		activatedAt: data.createdAt,
	});

	if (current) {
		await db.batch([
			db
				.update(organizationPurposeCharters)
				.set({ status: "superseded", supersededAt: data.createdAt })
				.where(eq(organizationPurposeCharters.id, current.id)),
			insert,
		]);
	} else {
		// The first charter gives legacy active objectives an explicit purpose
		// without rewriting them on every later revision. Future revisions leave
		// alignment visible for deliberate owner review.
		await db.batch([
			insert,
			db
				.update(tediObjectives)
				.set({ purposeCharterId: data.id, updatedAt: data.createdAt })
				.where(
					and(
						eq(tediObjectives.orgId, data.orgId),
						eq(tediObjectives.status, "active"),
						isNull(tediObjectives.purposeCharterId),
					),
				),
		]);
	}

	const created = await db
		.select()
		.from(organizationPurposeCharters)
		.where(eq(organizationPurposeCharters.id, data.id))
		.limit(1);
	return created[0]!;
}
