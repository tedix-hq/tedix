import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	skillEntries as d1SkillEntries,
	skillSchedules as d1SkillSchedules,
} from "../schema/cognitive";
import {
	type Organization,
	organizations as d1Organizations,
} from "../schema/organizations";
import { osWorkspaces as d1OsWorkspaces } from "../schema/os-workspaces";
import { projects as d1Projects } from "../schema/projects";
import { providerInstallations as d1ProviderInstallations } from "../schema/provider-installations";
import { chunkForBoundParams } from "../utils/batch";
import { countLabel } from "../utils/row-dependent-helpers";
import type { RowDependent } from "./row-dependents";

const DEPENDENT_LIST_LIMIT = 10;
const dependentTotal = sql<number>`count(*) over ()`
	.mapWith(Number)
	.as("dependent_total");

export function buildTediWorkspaceReferencesStatement(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
) {
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	return db
		.select({
			id: osWorkspaces.id,
			name: osWorkspaces.name,
			totalCount: dependentTotal,
		})
		.from(osWorkspaces)
		.where(
			and(
				eq(osWorkspaces.organizationId, orgId),
				eq(osWorkspaces.defaultTediId, tediId),
				eq(osWorkspaces.status, "active"),
			),
		)
		.orderBy(osWorkspaces.id)
		.limit(DEPENDENT_LIST_LIMIT);
}

export function buildTediProjectReferencesStatement(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
) {
	const projects = coreTable(db, d1Projects);
	return db
		.select({
			id: projects.id,
			name: projects.name,
			totalCount: dependentTotal,
		})
		.from(projects)
		.where(
			and(
				eq(projects.orgId, orgId),
				eq(projects.leadTediId, tediId),
				ne(projects.status, "archived"),
			),
		)
		.orderBy(projects.id)
		.limit(DEPENDENT_LIST_LIMIT);
}

export function buildTediInstallationReferencesStatement(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
) {
	const providerInstallations = coreTable(db, d1ProviderInstallations);
	const organizations = coreTable(db, d1Organizations);
	return db
		.select({
			id: providerInstallations.id,
			status: providerInstallations.status,
			externalTenantId: providerInstallations.externalTenantId,
			customerName: organizations.name,
			totalCount: dependentTotal,
		})
		.from(providerInstallations)
		.innerJoin(
			organizations,
			eq(organizations.id, providerInstallations.customerOrganizationId),
		)
		.where(
			and(
				eq(providerInstallations.customerOrganizationId, orgId),
				eq(providerInstallations.primaryTediId, tediId),
			),
		)
		.orderBy(providerInstallations.id)
		.limit(DEPENDENT_LIST_LIMIT);
}

export function buildTediScheduleReferencesStatement(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
) {
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const skillEntries = coreTable(db, d1SkillEntries);
	return db
		.select({
			id: skillSchedules.id,
			cron: skillSchedules.cron,
			lastFireAt: skillSchedules.lastFireAt,
			skillTitle: skillEntries.title,
			totalCount: dependentTotal,
		})
		.from(skillSchedules)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillSchedules.skillId),
				eq(skillEntries.organizationId, skillSchedules.organizationId),
			),
		)
		.where(
			and(
				eq(skillSchedules.organizationId, orgId),
				eq(skillSchedules.tediId, tediId),
				eq(skillSchedules.enabled, true),
			),
		)
		.orderBy(skillSchedules.id)
		.limit(DEPENDENT_LIST_LIMIT);
}

export function appendTediReferencePreview<
	Row extends { id: string; totalCount: number; lastFireAt?: string | null },
>(
	dependents: RowDependent[],
	kind: "workspace" | "project" | "installation" | "schedule",
	rows: readonly Row[],
	label: (row: Row) => string,
) {
	for (const row of rows) {
		dependents.push({
			key: `${kind}:${row.id}`,
			kind,
			label: label(row),
			lastSeenAt: row.lastFireAt ?? null,
			blocksArchive: true,
		});
	}

	const omitted = (rows[0]?.totalCount ?? 0) - rows.length;
	if (omitted > 0)
		dependents.push({
			key: `overflow:${kind}:${omitted}`,
			kind,
			label: `And ${countLabel(omitted, `more ${kind}`)}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
}

export function buildTediOrganizationReferencesStatement(
	db: DbQueryClient,
	orgId: string,
) {
	const organizations = coreTable(db, d1Organizations);
	return db
		.select({ metadata: organizations.metadata })
		.from(organizations)
		.where(eq(organizations.id, orgId))
		.limit(1);
}

export async function appendTediOrganizationReferences(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
	metadata: Organization["metadata"] | undefined,
	dependents: RowDependent[],
) {
	const stewardship = metadata?.workStewardship;
	if (stewardship?.defaultTediId === tediId)
		dependents.push({
			key: "stewardship:default",
			kind: "organization",
			label: "Organization work stewardship uses it as the default steward",
			lastSeenAt: null,
			blocksArchive: true,
		});
	const stewardedProjectIds = Object.entries(stewardship?.projectStewards ?? {})
		.filter(([, stewardId]) => stewardId === tediId)
		.map(([projectId]) => projectId);
	const stewardedKindEntries = Object.entries(
		stewardship?.workKindStewards ?? {},
	).filter(([, stewardId]) => stewardId === tediId);
	const ownedChannel = metadata?.ownedChannel;
	const isChannelPublisher = ownedChannel?.publisherTediId === tediId;
	if (stewardedProjectIds.length > 0 || stewardedKindEntries.length > 0) {
		const projects = coreTable(db, d1Projects);
		const stewardedProjects = (
			await Promise.all(
				chunkForBoundParams(stewardedProjectIds, 50).map((chunk) =>
					db
						.select({ id: projects.id, name: projects.name })
						.from(projects)
						.where(
							and(
								eq(projects.orgId, orgId),
								// bound-params: chunked by chunkForBoundParams
								inArray(projects.id, chunk),
							),
						),
				),
			)
		).flat();
		const projectNames = new Map(
			stewardedProjects.map((row) => [row.id, row.name]),
		);
		for (const projectId of stewardedProjectIds)
			dependents.push({
				key: `stewardship:project:${projectId}`,
				kind: "organization",
				label: `Work stewardship names it steward of the project "${projectNames.get(projectId) ?? projectId}"`,
				lastSeenAt: null,
				blocksArchive: true,
			});
		for (const [workKind] of stewardedKindEntries)
			dependents.push({
				key: `stewardship:kind:${workKind}`,
				kind: "organization",
				label: `Work stewardship names it steward for Work kind "${workKind}"`,
				lastSeenAt: null,
				blocksArchive: true,
			});
	}
	if (isChannelPublisher)
		dependents.push({
			key: "owned-channel:publisher",
			kind: "organization",
			label: "The organization's owned channel names it as the publishing tedi",
			lastSeenAt: null,
			blocksArchive: true,
		});
}
