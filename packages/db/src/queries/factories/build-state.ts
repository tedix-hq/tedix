import {
	and,
	desc,
	eq,
	exists,
	inArray,
	isNull,
	lte,
	ne,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import { skillEntries, skillSchedules } from "../../schema-pg/tables/skills";
import { tediObjectives as objectives } from "../../schema-pg/tables/tedis";
import {
	projects,
	workAttempts as attempts,
	workItems,
} from "../../schema-pg/tables/work";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import {
	type FactoryBinding,
	factoryHealthIntentId,
	readFactoryBinding,
} from "./binding";

/** Older factories filed their objective ID without declaring objective work. */
export async function renewFactoryHealthPurpose(
	db: DbQueryClient,
	params: {
		orgId: string;
		skillId: string;
		healthWorkItemId: string;
		now: string;
	},
): Promise<void> {
	const items = workItems;
	const binding = (key: string) =>
		sql`${projects.metadata} -> 'factory' ->> ${key}::text`;
	const objectiveId = sql<string>`coalesce(${projects.objectiveId}, ${binding("objectiveId")})`;
	await db
		.update(items)
		.set({
			workClass: "objective",
			objectiveId,
			purposeExceptionExpiresAt: null,
			admissionSpecRevision: crypto.randomUUID(),
			version: sql`${items.version} + 1`,
			updatedAt: params.now,
		})
		.from(projects)
		.where(
			and(
				eq(projects.orgId, params.orgId),
				eq(projects.status, "active"),
				eq(binding("skillId"), params.skillId),
				eq(items.orgId, params.orgId),
				eq(items.id, params.healthWorkItemId),
				eq(items.projectId, projects.id),
				eq(items.id, binding("healthWorkItemId")),
				eq(
					items.sourceIntentId,
					sql`'factory:' || (${binding("slug")}) || ':health'`,
				),
				isNull(items.parentWorkItemId),
				sql`NOT EXISTS (SELECT 1 FROM ${attempts}
			WHERE ${attempts.orgId} = ${params.orgId} AND ${attempts.workItemId} = ${items.id}
			AND ${attempts.runtimeState} IN ('queued','running','waiting','retrying')
			AND (${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${params.now}))`,
				inArray(items.disposition, ["proposed", "accepted"]),
				or(isNull(items.objectiveId), eq(items.objectiveId, objectiveId)),
				or(
					isNull(items.workClass),
					lte(items.purposeExceptionExpiresAt, params.now),
				),
				exists(
					db
						.select({ id: objectives.id })
						.from(objectives)
						.where(
							and(
								eq(objectives.id, objectiveId),
								eq(objectives.orgId, params.orgId),
								eq(objectives.status, "active"),
							),
						),
				),
			),
		);
}

/** Non-secret inputs resolved from the owning project, skill and Workspace. */
export interface FactoryRunContext {
	workspaceId: string | null;
	projectId: string;
	objectiveId: string | null;
	blueprintRevisionId: string | null;
	ownerTediId: string | null;
	healthWorkItemId: string | null;
	output: FactoryBinding["output"];
	resourceIds?: Record<string, string>;
}

export async function resolveFactoryRunContext(
	db: DbQueryClient,
	params: { orgId: string; skillId: string },
): Promise<FactoryRunContext | null> {
	const bindingSkillId = sql`${projects.metadata} #>> '{factory,skillId}'`;
	const sourceSkill = alias(skillEntries, "factory_source_skill");
	const rows = await db
		.select({
			projectId: projects.id,
			objectiveId: projects.objectiveId,
			metadata: projects.metadata,
			ownerTediId: skillEntries.tediId,
		})
		.from(projects)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, params.skillId),
				eq(skillEntries.organizationId, params.orgId),
			),
		)
		.innerJoin(
			sourceSkill,
			and(
				eq(sourceSkill.organizationId, params.orgId),
				or(
					eq(sourceSkill.id, skillEntries.id),
					and(
						eq(sourceSkill.id, skillEntries.sourceSkillId),
						eq(sourceSkill.tediId, skillEntries.tediId),
						eq(sourceSkill.revision, skillEntries.sourceRevision),
						eq(skillEntries.lifecycleState, "draft"),
						sql`${skillEntries.tags} @> '["workflow-improvement"]'::jsonb`,
					),
				),
			),
		)
		.where(
			and(
				eq(projects.orgId, params.orgId),
				eq(projects.status, "active"),
				eq(bindingSkillId, sourceSkill.id),
			),
		)
		.limit(2);
	if (rows.length > 1)
		throw new Error(
			"FACTORY_BINDING_AMBIGUOUS: skill belongs to multiple active factory projects",
		);
	const row = rows[0];
	if (!row) return null;
	const binding = readFactoryBinding(row.metadata);
	if (!binding)
		throw new Error(
			"FACTORY_BINDING_INVALID: bound project requires a factory slug",
		);
	let blueprintRevisionId: string | null = null;
	if (binding.workspaceId) {
		const [workspace] = await db
			.select({ revisionId: osWorkspaces.sourceBlueprintRevisionId })
			.from(osWorkspaces)
			.where(
				and(
					eq(osWorkspaces.organizationId, params.orgId),
					eq(osWorkspaces.id, binding.workspaceId),
					eq(osWorkspaces.status, "active"),
				),
			)
			.limit(1);
		if (!workspace)
			throw new Error(
				"FACTORY_WORKSPACE_UNAVAILABLE: bound Workspace is not active in this organization",
			);
		blueprintRevisionId = workspace.revisionId;
	}
	return {
		workspaceId: binding.workspaceId,
		projectId: row.projectId,
		objectiveId: row.objectiveId ?? binding.objectiveId,
		blueprintRevisionId,
		ownerTediId: row.ownerTediId,
		healthWorkItemId: binding.healthWorkItemId,
		output: binding.output,
		...(binding.resourceIds ? { resourceIds: binding.resourceIds } : {}),
	};
}

export interface FactoryBuildState {
	skill: {
		id: string;
		slug: string | null;
		title: string;
		tediId: string | null;
		lifecycleState: string | null;
		revision: number;
		content: string;
	} | null;
	schedule: { cron: string; enabled: boolean; nextFireAt: string } | null;
	/** The project already bound to this slug, else the project with the key. */
	project: typeof projects.$inferSelect | null;
	healthWorkItemId: string | null;
}

/** Everything an idempotent factory build needs to know, in one batch. */
export async function loadFactoryBuildState(
	db: DbQueryClient,
	params: { orgId: string; slug: string; projectKey: string },
): Promise<FactoryBuildState> {
	const bindingSlug = sql`${projects.metadata} #>> '{factory,slug}'`;
	const bindingSkillId = sql`${projects.metadata} #>> '{factory,skillId}'`;
	const { orgId, slug } = params;
	// Include the bound skill ID so a lane with a suffixed slug can still
	// be found when an archived skill holds the requested slug.
	const boundSkill = db
		.select({ skillId: sql<string>`${bindingSkillId}`.as("bound_skill_id") })
		.from(projects)
		.where(and(eq(projects.orgId, orgId), eq(bindingSlug, slug)));
	const [skillRows, boundRows, keyedRows, healthRows] = await db.batch([
		db
			.select({
				skill: {
					id: skillEntries.id,
					slug: skillEntries.slug,
					title: skillEntries.title,
					tediId: skillEntries.tediId,
					lifecycleState: skillEntries.lifecycleState,
					revision: skillEntries.revision,
					content: skillEntries.content,
				},
				schedule: {
					cron: skillSchedules.cron,
					enabled: skillSchedules.enabled,
					nextFireAt: skillSchedules.nextFireAt,
				},
			})
			.from(skillEntries)
			.leftJoin(
				skillSchedules,
				and(
					eq(skillSchedules.skillId, skillEntries.id),
					eq(skillSchedules.organizationId, skillEntries.organizationId),
				),
			)
			.where(
				and(
					eq(skillEntries.organizationId, orgId),
					ne(skillEntries.lifecycleState, "archived"),
					or(
						// bound-params: a SQL subquery, not a bound list.
						inArray(skillEntries.id, boundSkill),
						eq(skillEntries.slug, slug),
					),
				),
			)
			.orderBy(desc(skillEntries.revision), desc(skillEntries.createdAt))
			.limit(1),
		db
			.select()
			.from(projects)
			.where(and(eq(projects.orgId, orgId), eq(bindingSlug, slug)))
			.limit(1),
		db
			.select()
			.from(projects)
			.where(
				and(eq(projects.orgId, orgId), eq(projects.key, params.projectKey)),
			)
			.limit(1),
		db
			.select({ id: workItems.id })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					eq(workItems.sourceIntentId, factoryHealthIntentId(slug)),
				),
			)
			.limit(1),
	]);
	const selected = skillRows[0];
	const schedule = selected?.schedule;
	return {
		skill: selected?.skill ?? null,
		schedule: schedule
			? {
					cron: schedule.cron,
					enabled: Boolean(schedule.enabled),
					nextFireAt: schedule.nextFireAt,
				}
			: null,
		project: boundRows[0] ?? keyedRows[0] ?? null,
		healthWorkItemId: healthRows[0]?.id ?? null,
	};
}
