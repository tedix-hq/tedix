import {
	and,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	isNull,
	isNotNull,
	ne,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import {
	type CognitiveVisibility,
	type SkillEntry,
	skillEntries,
} from "../../schema/cognitive";
import type { SkillLifecycleState } from "../skill-lifecycle-types";
import { readableSkillCondition } from "./skill-lookups";

// Summary listings retain frontmatter for tool links, never procedure bodies or files.
const {
	content: _content,
	files: _files,
	inputSchema: _inputSchema,
	agentSkillsFormat: _agentSkillsFormat,
	archivedFrom: _archivedFrom,
	revisionReasoning: _revisionReasoning,
	...skillSummaryColumns
} = getColumns(skillEntries);
function skillSummaryProjection(db: object) {
	const [newline, carriageReturn, find] =
		coreStore(db) === "postgres"
			? [sql`chr(10)`, sql`chr(13)`, sql`strpos`]
			: [sql`char(10)`, sql`char(13)`, sql`instr`];
	return {
		...skillSummaryColumns,
		content: sql<string>`CASE
		WHEN (substr(${skillEntries.content}, 1, 4) = '---' || ${newline} OR substr(${skillEntries.content}, 1, 5) = '---' || ${carriageReturn} || ${newline})
			AND ${find}(${skillEntries.content}, ${newline} || '---') > 0
		THEN substr(${skillEntries.content}, 1, ${find}(${skillEntries.content}, ${newline} || '---') + 3)
		ELSE '' END || ${newline} || '[summary view — fetch this skill by id or slug for the full SKILL.md]'`.as(
			"content",
		),
		files: sql<null>`NULL`.as("files"),
		inputSchema: sql<null>`NULL`.as("input_schema"),
		agentSkillsFormat: sql<null>`NULL`.as("agent_skills_format"),
		archivedFrom: sql<null>`NULL`.as("archived_from"),
		revisionReasoning: sql<null>`NULL`.as("revision_reasoning"),
	};
}

function improvementTag(db: object): SQL {
	return coreStore(db) === "postgres"
		? sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${skillEntries.tags}) = 'array' THEN ${skillEntries.tags} ELSE '[]'::jsonb END) AS tag(value) WHERE tag.value = 'workflow-improvement')`
		: sql`EXISTS (SELECT 1 FROM json_each(${skillEntries.tags}) WHERE value = 'workflow-improvement')`;
}

export async function listAllSkillsForOrg(
	db: DbClient,
	orgId: string,
	options?: {
		appId?: string;
		domainId?: string;
		lifecycleState?: SkillLifecycleState;
		excludeArchived?: boolean;
		/** Keep only reviewed skills: drafts (and unset lifecycle) are left out. */
		excludeDrafts?: boolean;
		catalogView?: "reusable" | "lessons" | "scripts";
		excludeImprovements?: boolean;
		improvementsOf?: string;
		limit?: number;
		offset?: number;
		query?: string;
		folderPath?: string | null;
		recursive?: boolean;
		tediId?: string;
		visibility?: CognitiveVisibility;
		summary?: boolean;
	},
): Promise<{ entries: SkillEntry[]; total: number }> {
	const conditions = [eq(skillEntries.organizationId, orgId)];
	if (options?.catalogView) {
		const tags =
			coreStore(db) === "postgres"
				? sql`jsonb_array_elements_text(coalesce(${skillEntries.tags}, '[]'::jsonb))`
				: sql`json_each(${skillEntries.tags})`;
		const category = sql`case
			when exists (select 1 from ${tags} where value = 'flow-ephemeral')
				then 'scripts'
			when exists (select 1 from ${tags} where value = 'trajectory-mined')
				or (exists (select 1 from ${tags} where value = 'auto-suggested')
					and exists (select 1 from ${tags} where value = 'muscle-memory'))
				then 'lessons'
			else 'reusable'
		end`;
		conditions.push(sql`${category} = ${options.catalogView}`);
	}
	if (options?.excludeImprovements) {
		conditions.push(
			sql`(${skillEntries.sourceSkillId} IS NULL OR NOT ${improvementTag(db)})`,
		);
	}
	if (options?.improvementsOf) {
		conditions.push(
			eq(skillEntries.sourceSkillId, options.improvementsOf),
			improvementTag(db),
		);
	}
	if (options?.excludeArchived) {
		conditions.push(
			or(
				isNull(skillEntries.lifecycleState),
				ne(skillEntries.lifecycleState, "archived"),
			)!,
		);
	}
	if (options?.excludeDrafts) {
		conditions.push(ne(skillEntries.lifecycleState, "draft"));
	}
	if (options?.visibility) {
		conditions.push(eq(skillEntries.visibility, options.visibility));
	}
	if (options?.appId) {
		conditions.push(eq(skillEntries.appId, options.appId));
	}
	if (options?.domainId) {
		conditions.push(eq(skillEntries.domainId, options.domainId));
	}
	if (options?.tediId) {
		conditions.push(readableSkillCondition(options.tediId));
		if (!options.lifecycleState)
			conditions.push(ne(skillEntries.lifecycleState, "draft"));
		const override = alias(coreTable(db, skillEntries), "tedi_skill_override");
		// Selecting a constant keeps this per-row probe inside the covering
		// idx_skill_entries_org_tedi_supersedes index.
		conditions.push(
			notExists(
				db
					.select({ one: sql`1` })
					.from(override)
					.where(
						and(
							eq(override.organizationId, orgId),
							eq(override.tediId, options.tediId),
							eq(override.supersedesId, skillEntries.id),
							options.excludeArchived
								? ne(override.lifecycleState, "archived")
								: undefined,
							options.lifecycleState
								? eq(override.lifecycleState, options.lifecycleState)
								: ne(override.lifecycleState, "draft"),
						),
					),
			),
		);
	}
	if (options?.lifecycleState) {
		conditions.push(eq(skillEntries.lifecycleState, options.lifecycleState));
	}
	if (options?.folderPath === null) {
		conditions.push(isNull(skillEntries.folderPath));
	} else if (options?.folderPath !== undefined) {
		const folderPath = options.folderPath;
		conditions.push(
			options.recursive
				? sql`(${skillEntries.folderPath} = ${folderPath} OR ${skillEntries.folderPath} LIKE ${`${escapeLikePattern(folderPath)}/%`} ESCAPE '\\')`
				: eq(skillEntries.folderPath, folderPath),
		);
	}
	const query = options?.query?.trim().toLowerCase();
	if (query) {
		const pattern = `%${escapeLikePattern(query)}%`;
		conditions.push(sql`(
			lower(${skillEntries.title}) LIKE ${pattern} ESCAPE '\\'
			OR lower(coalesce(${skillEntries.slug}, '')) LIKE ${pattern} ESCAPE '\\'
			OR lower(coalesce(${skillEntries.description}, '')) LIKE ${pattern} ESCAPE '\\'
			OR lower(coalesce(${skillEntries.folderPath}, '')) LIKE ${pattern} ESCAPE '\\'
		)`);
	}
	const whereClause = and(...conditions);
	const [entries, total] = await Promise.all([
		db
			.select(
				options?.summary
					? skillSummaryProjection(db)
					: getColumns(skillEntries),
			)
			.from(skillEntries)
			.where(whereClause)
			// id breaks ties so offset pages never repeat or skip a skill.
			.orderBy(
				...(options?.catalogView
					? [
							sql`case
						when ${skillEntries.lifecycleState} in ('active', 'proven', 'crystallized') then 0
						when ${skillEntries.lifecycleState} = 'archived' then 2
						else 1 end`,
						]
					: []),
				desc(skillEntries.updatedAt),
				desc(skillEntries.successCount),
				desc(skillEntries.id),
			)
			.limit(Math.min(options?.limit ?? 50, 200))
			.offset(options?.offset ?? 0),
		db.$count(skillEntries, whereClause),
	]);
	return { entries, total };
}

export type ExecutableSkillWorkflowDefinition = Pick<
	SkillEntry,
	| "id"
	| "tediId"
	| "title"
	| "slug"
	| "description"
	| "revision"
	| "lifecycleState"
	| "updatedAt"
>;

/**
 * List only skills that own the canonical executable workflow source.
 *
 * Keep this predicate in SQL: filtering a generic skill page in the API would
 * make dynamic-workflow totals and pagination incorrect for large tenants.
 */
export async function listExecutableSkillWorkflowsForOrg(
	db: DbClient,
	orgId: string,
	options?: {
		lifecycleState?: SkillLifecycleState;
		excludeImprovements?: boolean;
		limit?: number;
		offset?: number;
		query?: string;
	},
): Promise<{
	entries: ExecutableSkillWorkflowDefinition[];
	total: number;
}> {
	const conditions: SQL[] = [
		eq(skillEntries.organizationId, orgId),
		coreStore(db) === "postgres"
			? sql`jsonb_typeof(${skillEntries.files} -> 'scripts/workflow.ts') = 'string'`
			: sql`json_type(${skillEntries.files}, '$."scripts/workflow.ts"') = 'text'`,
	];
	if (options?.excludeImprovements) {
		conditions.push(
			sql`(${skillEntries.sourceSkillId} IS NULL OR NOT ${improvementTag(db)})`,
		);
	}
	if (options?.lifecycleState) {
		conditions.push(eq(skillEntries.lifecycleState, options.lifecycleState));
	}
	const query = options?.query?.trim().toLowerCase();
	if (query) {
		const pattern = `%${escapeLikePattern(query)}%`;
		conditions.push(sql`(
			lower(${skillEntries.title}) LIKE ${pattern} ESCAPE '\\'
			OR lower(coalesce(${skillEntries.slug}, '')) LIKE ${pattern} ESCAPE '\\'
			OR lower(coalesce(${skillEntries.description}, '')) LIKE ${pattern} ESCAPE '\\'
		)`);
	}
	const whereClause = and(...conditions);
	const [entries, total] = await Promise.all([
		db
			.select({
				id: skillEntries.id,
				tediId: skillEntries.tediId,
				title: skillEntries.title,
				slug: skillEntries.slug,
				description: skillEntries.description,
				revision: skillEntries.revision,
				lifecycleState: skillEntries.lifecycleState,
				updatedAt: skillEntries.updatedAt,
			})
			.from(skillEntries)
			.where(whereClause)
			.orderBy(desc(skillEntries.updatedAt), desc(skillEntries.revision))
			.limit(Math.min(options?.limit ?? 50, 200))
			.offset(options?.offset ?? 0),
		db.$count(skillEntries, whereClause),
	]);
	return { entries, total };
}

function escapeLikePattern(value: string): string {
	return value.replace(/[\\%_]/g, "\\$&");
}

export async function listSkillPromotionCandidates(
	db: DbClient,
	orgId: string,
	options?: {
		appId?: string;
		lifecycleStates?: SkillLifecycleState[];
		limit?: number;
		minSuccessCount?: number;
		offset?: number;
		tediId?: string;
	},
): Promise<{ entries: SkillEntry[]; total: number }> {
	const lifecycleStates = options?.lifecycleStates?.length
		? options.lifecycleStates
		: (["active", "proven"] satisfies SkillLifecycleState[]);
	const minSuccessCount = Math.max(options?.minSuccessCount ?? 1, 0);
	const conditions = [
		eq(skillEntries.organizationId, orgId),
		isNotNull(skillEntries.tediId),
		// bound-params: subset of the closed SkillLifecycleState enum
		inArray(skillEntries.lifecycleState, lifecycleStates),
		gte(skillEntries.successCount, minSuccessCount),
	];
	if (options?.tediId) {
		conditions.push(eq(skillEntries.tediId, options.tediId));
	}
	if (options?.appId) {
		conditions.push(eq(skillEntries.appId, options.appId));
	}
	const whereClause = and(...conditions);
	const [entries, total] = await Promise.all([
		db
			.select()
			.from(skillEntries)
			.where(whereClause)
			.orderBy(
				desc(skillEntries.successCount),
				desc(skillEntries.updatedAt),
				desc(skillEntries.id),
			)
			.limit(Math.min(options?.limit ?? 50, 200))
			.offset(options?.offset ?? 0),
		db.$count(skillEntries, whereClause),
	]);
	return { entries, total };
}
