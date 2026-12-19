import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	skillEntries as d1SkillEntries,
	skillSchedules as d1SkillSchedules,
} from "../schema/cognitive";
import { organizations as d1Organizations } from "../schema/organizations";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import { osWorkspaces as d1OsWorkspaces } from "../schema/os-workspaces";
import { projects as d1Projects } from "../schema/projects";
import { providerInstallations as d1ProviderInstallations } from "../schema/provider-installations";
import { workAttempts as d1WorkAttempts } from "../schema/work-attempts";
import { workItems as d1WorkItems } from "../schema/work-items";
import { chunkForBoundParams } from "../utils/batch";
import {
	countLabel,
	LIVE_EXECUTION_STATES,
	OPEN_WORK_DISPOSITIONS,
} from "../utils/row-dependent-helpers";
import type { RowDependent } from "./row-dependents";

const DEPENDENT_LIST_LIMIT = 10;
const dependentTotal = sql<number>`count(*) over ()`
	.mapWith(Number)
	.as("dependent_total");

const LIVE_ATTEMPT_STATES = [
	"queued",
	"running",
	"waiting",
	"retrying",
] as const;

function appendOverflow(
	dependents: RowDependent[],
	kind: "workspace" | "project" | "installation" | "schedule",
	rows: readonly { totalCount: number }[],
) {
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

export async function listTediDependents(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
): Promise<RowDependent[]> {
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const projects = coreTable(db, d1Projects);
	const providerInstallations = coreTable(db, d1ProviderInstallations);
	const organizations = coreTable(db, d1Organizations);
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const skillSchedules = coreTable(db, d1SkillSchedules);
	const skillEntries = coreTable(db, d1SkillEntries);
	const [
		defaultWorkspaces,
		ledProjects,
		installations,
		organization,
		stewardedWork,
		accountableWork,
		executorWork,
		liveAttempts,
		liveExecutions,
		schedules,
		ownedSkills,
	] = await db.batch([
		db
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
			.limit(DEPENDENT_LIST_LIMIT),
		db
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
			.limit(DEPENDENT_LIST_LIMIT),
		db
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
			.limit(DEPENDENT_LIST_LIMIT),
		db
			.select({ metadata: organizations.metadata })
			.from(organizations)
			.where(eq(organizations.id, orgId))
			.limit(1),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					eq(workItems.stewardType, "tedi"),
					eq(workItems.stewardId, tediId),
					inArray(workItems.disposition, [...OPEN_WORK_DISPOSITIONS]),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					eq(workItems.accountableOwnerType, "tedi"),
					eq(workItems.accountableOwnerId, tediId),
					inArray(workItems.disposition, [...OPEN_WORK_DISPOSITIONS]),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					eq(workItems.executorType, "tedi"),
					eq(workItems.executorId, tediId),
					inArray(workItems.disposition, [...OPEN_WORK_DISPOSITIONS]),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.orgId, orgId),
					eq(workAttempts.executorType, "tedi"),
					eq(workAttempts.executorId, tediId),
					inArray(workAttempts.runtimeState, [...LIVE_ATTEMPT_STATES]),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(osGadgetExecutions)
			.where(
				and(
					eq(osGadgetExecutions.organizationId, orgId),
					eq(osGadgetExecutions.tediId, tediId),
					inArray(osGadgetExecutions.status, [...LIVE_EXECUTION_STATES]),
				),
			),
		db
			.select({
				scheduleId: skillSchedules.id,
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
			.limit(DEPENDENT_LIST_LIMIT),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(skillEntries)
			.where(
				and(
					eq(skillEntries.organizationId, orgId),
					eq(skillEntries.tediId, tediId),
					ne(skillEntries.lifecycleState, "archived"),
				),
			),
	]);

	const dependents: RowDependent[] = [];
	for (const row of defaultWorkspaces)
		dependents.push({
			key: `workspace:${row.id}`,
			kind: "workspace",
			label: `Answers chat by default in the Workspace "${row.name}"`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	appendOverflow(dependents, "workspace", defaultWorkspaces);
	for (const row of ledProjects)
		dependents.push({
			key: `project:${row.id}`,
			kind: "project",
			label: `Leads the project "${row.name}"`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	appendOverflow(dependents, "project", ledProjects);
	for (const row of installations)
		dependents.push({
			key: `installation:${row.id}`,
			kind: "installation",
			label: `Primary tedi of an embedded app installation in ${row.customerName} (${row.status})`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	appendOverflow(dependents, "installation", installations);

	const metadata = organization[0]?.metadata;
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

	const stewarded = stewardedWork[0]?.count ?? 0;
	if (stewarded > 0)
		dependents.push({
			key: "work:stewarded",
			kind: "work_item",
			label: `Stewards ${countLabel(stewarded, "open Work Item")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const accountable = accountableWork[0]?.count ?? 0;
	if (accountable > 0)
		dependents.push({
			key: "work:accountable",
			kind: "work_item",
			label: `Is the accountable owner of ${countLabel(accountable, "open Work Item")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const executor = executorWork[0]?.count ?? 0;
	if (executor > 0)
		dependents.push({
			key: "work:executor",
			kind: "work_item",
			label: `Is named executor on ${countLabel(executor, "open Work Item")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const attempts = liveAttempts[0]?.count ?? 0;
	if (attempts > 0)
		dependents.push({
			key: "attempts:live",
			kind: "attempt",
			label: `Has ${countLabel(attempts, "live Work Attempt")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const executions = liveExecutions[0]?.count ?? 0;
	if (executions > 0)
		dependents.push({
			key: "executions:live",
			kind: "execution",
			label: `Has ${countLabel(executions, "unfinished app execution")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	for (const row of schedules)
		dependents.push({
			key: `schedule:${row.scheduleId}`,
			kind: "schedule",
			label: `Runs the schedule "${row.skillTitle}" (${row.cron})`,
			lastSeenAt: row.lastFireAt,
			blocksArchive: true,
		});
	appendOverflow(dependents, "schedule", schedules);
	const skills = ownedSkills[0]?.count ?? 0;
	if (skills > 0)
		dependents.push({
			key: "skills:owned",
			kind: "skill",
			label: `Owns ${countLabel(skills, "skill")}`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	return dependents;
}
