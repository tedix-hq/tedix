import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { organizations as d1Organizations } from "../schema/organizations";
import { osCollaborationProposals as d1OsCollaborationProposals } from "../schema/os-collaboration-proposals";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import { osGadgets as d1OsGadgets } from "../schema/os-gadgets";
import {
	osWorkspaces as d1OsWorkspaces,
	osWorkspaceProjects as d1OsWorkspaceProjects,
} from "../schema/os-workspaces";
import {
	osReviewBatches as d1OsReviewBatches,
	osShareLinks as d1OsShareLinks,
	osShareSkillReadGrants as d1OsShareSkillReadGrants,
} from "../schema/os-shares";
import { projects as d1Projects } from "../schema/projects";
import { providerInstallations as d1ProviderInstallations } from "../schema/provider-installations";
import { workspaceOutputIndex as d1WorkspaceOutputIndex } from "../schema/workspace-feed";
import {
	countLabel,
	LIVE_EXECUTION_STATES,
} from "../utils/row-dependent-helpers";
import type { RowDependent } from "./row-dependents";

export async function listOutputDependents(
	db: DbQueryClient,
	orgId: string,
	outputId: string,
): Promise<RowDependent[]> {
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const projects = coreTable(db, d1Projects);
	const osReviewBatches = coreTable(db, d1OsReviewBatches);
	const [shares, openProposals, factoryProjects, reviewBatches] =
		await db.batch([
			db
				.select({ count: sql<number>`count(*)`.mapWith(Number) })
				.from(osShareLinks)
				.where(
					and(
						eq(osShareLinks.organizationId, orgId),
						eq(osShareLinks.resourceType, "output"),
						eq(osShareLinks.resourceId, outputId),
						isNull(osShareLinks.revokedAt),
					),
				),
			db
				.select({ count: sql<number>`count(*)`.mapWith(Number) })
				.from(osCollaborationProposals)
				.where(
					and(
						eq(osCollaborationProposals.organizationId, orgId),
						eq(osCollaborationProposals.documentType, "output"),
						eq(osCollaborationProposals.documentId, outputId),
						eq(osCollaborationProposals.status, "open"),
					),
				),
			db
				.select({
					id: projects.id,
					name: projects.name,
					factoryName: jsonRead(db, projects.metadata, ["factory", "name"]),
				})
				.from(projects)
				.where(
					and(
						eq(projects.orgId, orgId),
						eq(projects.status, "active"),
						eq(
							jsonRead(db, projects.metadata, ["factory", "output", "id"]),
							outputId,
						),
					),
				),
			db
				.select({ count: sql<number>`count(*)`.mapWith(Number) })
				.from(osReviewBatches)
				.where(
					and(
						eq(osReviewBatches.organizationId, orgId),
						eq(osReviewBatches.sourceOutputId, outputId),
					),
				),
		]);

	const dependents: RowDependent[] = [];
	const shareCount = shares[0]?.count ?? 0;
	if (shareCount > 0)
		dependents.push({
			key: "shares:active",
			kind: "share_link",
			label: `Has ${countLabel(shareCount, "active share link")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const proposalCount = openProposals[0]?.count ?? 0;
	if (proposalCount > 0)
		dependents.push({
			key: "proposals:open",
			kind: "proposal",
			label: `Has ${countLabel(proposalCount, "open collaboration proposal")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	for (const row of factoryProjects)
		dependents.push({
			key: `factory:${row.id}`,
			kind: "factory",
			label: `The factory "${row.factoryName ?? row.name}" writes its summary here`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const batches = reviewBatches[0]?.count ?? 0;
	if (batches > 0)
		dependents.push({
			key: "reviews:batches",
			kind: "review_batch",
			label: `Has ${countLabel(batches, "review batch")}`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	return dependents;
}

export async function listWorkspaceDependents(
	db: DbQueryClient,
	orgId: string,
	workspaceId: string,
): Promise<RowDependent[]> {
	const providerInstallations = coreTable(db, d1ProviderInstallations);
	const organizations = coreTable(db, d1Organizations);
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const projects = coreTable(db, d1Projects);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const osGadgets = coreTable(db, d1OsGadgets);
	const workspaceOutputIndex = coreTable(db, d1WorkspaceOutputIndex);
	const [
		installations,
		linkedProjects,
		shares,
		openProposals,
		activeGadgets,
		activeOutputs,
		factoryProjects,
	] = await db.batch([
		db
			.select({
				id: providerInstallations.id,
				status: providerInstallations.status,
				customerName: organizations.name,
			})
			.from(providerInstallations)
			.innerJoin(
				organizations,
				eq(organizations.id, providerInstallations.customerOrganizationId),
			)
			.where(
				and(
					eq(providerInstallations.customerOrganizationId, orgId),
					eq(providerInstallations.primaryWorkspaceId, workspaceId),
				),
			),
		db
			.select({
				projectId: osWorkspaceProjects.projectId,
				name: projects.name,
			})
			.from(osWorkspaceProjects)
			.innerJoin(
				projects,
				and(
					eq(projects.orgId, osWorkspaceProjects.organizationId),
					eq(projects.id, osWorkspaceProjects.projectId),
				),
			)
			.where(
				and(
					eq(osWorkspaceProjects.organizationId, orgId),
					eq(osWorkspaceProjects.workspaceId, workspaceId),
					eq(osWorkspaceProjects.status, "active"),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osShareLinks)
			.where(
				and(
					eq(osShareLinks.organizationId, orgId),
					eq(osShareLinks.resourceType, "workspace"),
					eq(osShareLinks.resourceId, workspaceId),
					isNull(osShareLinks.revokedAt),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osCollaborationProposals)
			.where(
				and(
					eq(osCollaborationProposals.organizationId, orgId),
					eq(osCollaborationProposals.workspaceId, workspaceId),
					eq(osCollaborationProposals.status, "open"),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osGadgets)
			.where(
				and(
					eq(osGadgets.organizationId, orgId),
					eq(osGadgets.workspaceId, workspaceId),
					eq(osGadgets.status, "active"),
				),
			),
		db
			.select({
				count:
					sql<number>`count(distinct ${workspaceOutputIndex.outputId})`.mapWith(
						Number,
					),
			})
			.from(workspaceOutputIndex)
			.where(
				and(
					eq(workspaceOutputIndex.organizationId, orgId),
					eq(workspaceOutputIndex.workspaceId, workspaceId),
					eq(workspaceOutputIndex.isCurrent, 1),
					eq(workspaceOutputIndex.status, "active"),
				),
			),
		db
			.select({
				id: projects.id,
				name: projects.name,
				factoryName: jsonRead(db, projects.metadata, ["factory", "name"]),
			})
			.from(projects)
			.where(
				and(
					eq(projects.orgId, orgId),
					eq(projects.status, "active"),
					eq(
						jsonRead(db, projects.metadata, ["factory", "workspaceId"]),
						workspaceId,
					),
				),
			),
	]);

	const dependents: RowDependent[] = [];
	for (const row of installations)
		dependents.push({
			key: `installation:${row.id}`,
			kind: "installation",
			label: `Primary workspace of an embedded app installation in ${row.customerName} (${row.status})`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	for (const row of linkedProjects)
		dependents.push({
			key: `project:${row.projectId}`,
			kind: "project",
			label: `Linked to the project "${row.name}"`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	const shareCount = shares[0]?.count ?? 0;
	if (shareCount > 0)
		dependents.push({
			key: "shares:active",
			kind: "share_link",
			label: `Has ${countLabel(shareCount, "active share link")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const proposalCount = openProposals[0]?.count ?? 0;
	if (proposalCount > 0)
		dependents.push({
			key: "proposals:open",
			kind: "proposal",
			label: `Has ${countLabel(proposalCount, "open collaboration proposal")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const gadgets = activeGadgets[0]?.count ?? 0;
	if (gadgets > 0)
		dependents.push({
			key: "gadgets:active",
			kind: "gadget",
			label: `Contains ${countLabel(gadgets, "active app")}`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	const outputs = activeOutputs[0]?.count ?? 0;
	if (outputs > 0)
		dependents.push({
			key: "outputs:active",
			kind: "output",
			label: `Holds ${countLabel(outputs, "active output")}`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	for (const row of factoryProjects)
		dependents.push({
			key: `factory:${row.id}`,
			kind: "factory",
			label: `Used by the factory "${row.factoryName ?? row.name}"`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	return dependents;
}

export async function listGadgetDependents(
	db: DbQueryClient,
	orgId: string,
	gadgetId: string,
	readGrantCount?: number,
): Promise<RowDependent[]> {
	const osCollaborationProposals = coreTable(db, d1OsCollaborationProposals);
	const osShareLinks = coreTable(db, d1OsShareLinks);
	const osShareSkillReadGrants = coreTable(db, d1OsShareSkillReadGrants);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const [openProposals, shares, liveExecutions] = await db.batch([
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osCollaborationProposals)
			.where(
				and(
					eq(osCollaborationProposals.organizationId, orgId),
					eq(osCollaborationProposals.documentType, "gadget"),
					eq(osCollaborationProposals.documentId, gadgetId),
					eq(osCollaborationProposals.status, "open"),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osShareLinks)
			.where(
				and(
					eq(osShareLinks.organizationId, orgId),
					eq(osShareLinks.resourceType, "gadget"),
					eq(osShareLinks.resourceId, gadgetId),
					isNull(osShareLinks.revokedAt),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osGadgetExecutions)
			.where(
				and(
					eq(osGadgetExecutions.organizationId, orgId),
					eq(osGadgetExecutions.gadgetId, gadgetId),
					inArray(osGadgetExecutions.status, [...LIVE_EXECUTION_STATES]),
				),
			),
	]);

	const dependents: RowDependent[] = [];
	const proposalCount = openProposals[0]?.count ?? 0;
	if (proposalCount > 0)
		dependents.push({
			key: "proposals:open",
			kind: "proposal",
			label: `Has ${countLabel(proposalCount, "open collaboration proposal")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const shareCount = shares[0]?.count ?? 0;
	if (shareCount > 0)
		dependents.push({
			key: "shares:active",
			kind: "share_link",
			label: `Has ${countLabel(shareCount, "active share link")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const grants =
		readGrantCount ??
		(
			await db
				.select({ count: sql<number>`count(*)`.mapWith(Number) })
				.from(osShareSkillReadGrants)
				.where(
					and(
						eq(osShareSkillReadGrants.organizationId, orgId),
						eq(osShareSkillReadGrants.gadgetId, gadgetId),
						isNull(osShareSkillReadGrants.revokedAt),
					),
				)
		)[0]?.count ??
		0;
	if (grants > 0)
		dependents.push({
			key: "grants:skill-read",
			kind: "share_link",
			label: `Has ${countLabel(grants, "skill read grant")} for shared links`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const executions = liveExecutions[0]?.count ?? 0;
	if (executions > 0)
		dependents.push({
			key: "executions:live",
			kind: "execution",
			label: `Has ${countLabel(executions, "unfinished execution")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	return dependents;
}
