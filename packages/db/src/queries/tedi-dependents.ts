import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { skillEntries as d1SkillEntries } from "../schema/cognitive";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import { workAttempts as d1WorkAttempts } from "../schema/work-attempts";
import { workItems as d1WorkItems } from "../schema/work-items";
import {
	countLabel,
	LIVE_EXECUTION_STATES,
	OPEN_WORK_DISPOSITIONS,
} from "../utils/row-dependent-helpers";
import type { RowDependent } from "./row-dependents";
import {
	appendTediOrganizationReferences,
	appendTediReferencePreview,
	buildTediInstallationReferencesStatement,
	buildTediOrganizationReferencesStatement,
	buildTediProjectReferencesStatement,
	buildTediScheduleReferencesStatement,
	buildTediWorkspaceReferencesStatement,
} from "./tedi-dependent-references";

const LIVE_ATTEMPT_STATES = [
	"queued",
	"running",
	"waiting",
	"retrying",
] as const;

export async function listTediDependents(
	db: DbQueryClient,
	orgId: string,
	tediId: string,
): Promise<RowDependent[]> {
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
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
		buildTediWorkspaceReferencesStatement(db, orgId, tediId),
		buildTediProjectReferencesStatement(db, orgId, tediId),
		buildTediInstallationReferencesStatement(db, orgId, tediId),
		buildTediOrganizationReferencesStatement(db, orgId),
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
		buildTediScheduleReferencesStatement(db, orgId, tediId),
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
	appendTediReferencePreview(
		dependents,
		"workspace",
		defaultWorkspaces,
		(row) => `Answers chat by default in the Workspace "${row.name}"`,
	);
	appendTediReferencePreview(
		dependents,
		"project",
		ledProjects,
		(row) => `Leads the project "${row.name}"`,
	);
	appendTediReferencePreview(
		dependents,
		"installation",
		installations,
		(row) =>
			`Primary tedi of an embedded app installation in ${row.customerName} (${row.status})`,
	);
	await appendTediOrganizationReferences(
		db,
		orgId,
		tediId,
		organization[0]?.metadata,
		dependents,
	);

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
	appendTediReferencePreview(
		dependents,
		"schedule",
		schedules,
		(row) => `Runs the schedule "${row.skillTitle}" (${row.cron})`,
	);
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
