import {
	and,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	isNotNull,
	isNull,
	ne,
	notExists,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbClient } from "../../client";
import { containsWords, nameMatchRank } from "../../core-store/pg-sql";
import { skillEntries } from "../../schema-pg/tables/skills";

import {
	type CognitiveVisibility,
	type SkillEntry,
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
function skillSummaryProjection() {
	const [newline, carriageReturn, find] = [
		sql`chr(10)`,
		sql`chr(13)`,
		sql`strpos`,
	];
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

function improvementTag(): SQL {
	return sql`EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(${skillEntries.tags}) = 'array' THEN ${skillEntries.tags} ELSE '[]'::jsonb END) AS tag(value) WHERE tag.value = 'workflow-improvement')`;
}

/**
 * The ids on one page and the exact number of matches, from one scan.
 *
 * The window holds every match, so it carries ids and sort keys only: with
 * whole skill rows it spills to disk in large organizations. Callers join the
 * page back to `skill_entries` for its columns and repeat `orderBy`, which must
 * end in a unique key.
 */
function buildSkillPageSubquery(
	db: DbClient,
	whereClause: SQL | undefined,
	orderBy: SQL[],
	options: { limit?: number; offset?: number } | undefined,
) {
	return db
		.select({
			id: sql<string>`${skillEntries.id}`.as("page_skill_id"),
			total: sql<number>`count(*) over ()`.mapWith(Number).as("page_total"),
		})
		.from(skillEntries)
		.where(whereClause)
		.orderBy(...orderBy)
		.limit(Math.min(options?.limit ?? 50, 200))
		.offset(options?.offset ?? 0)
		.as("skill_page");
}

async function splitSkillPage<T>(
	db: DbClient,
	whereClause: SQL | undefined,
	options: { limit?: number; offset?: number } | undefined,
	rows: { entry: T; total: number }[],
): Promise<{ entries: T[]; total: number }> {
	const entries = rows.map((row) => row.entry);
	if (rows[0]) return { entries, total: rows[0].total };
	// An empty first page means no matches. Any other empty page has no row to
	// carry the total, so only then count separately.
	const noMatches = !options?.offset && options?.limit !== 0;
	return {
		entries,
		total: noMatches ? 0 : await db.$count(skillEntries, whereClause),
	};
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
		const tags = sql`jsonb_array_elements_text(coalesce(${skillEntries.tags}, '[]'::jsonb))`;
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
			sql`(${skillEntries.sourceSkillId} IS NULL OR NOT ${improvementTag()})`,
		);
	}
	if (options?.improvementsOf) {
		conditions.push(
			eq(skillEntries.sourceSkillId, options.improvementsOf),
			improvementTag(),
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
		const override = alias(skillEntries, "tedi_skill_override");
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
	const query = options?.query?.trim();
	if (query) {
		conditions.push(
			...containsWords(
				sql`lower(concat_ws(' ', ${skillEntries.title}, ${skillEntries.slug}, ${skillEntries.description}, ${skillEntries.folderPath}))`,
				query,
			),
		);
	}
	const whereClause = and(...conditions);
	const orderBy = [
		// A short page of search results must not cut off the named skill.
		...(query ? [nameMatchRank(skillEntries.title, query)] : []),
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
		// id breaks ties so offset pages never repeat or skip a skill.
		desc(skillEntries.id),
	];
	const page = buildSkillPageSubquery(db, whereClause, orderBy, options);
	const rows = await db
		.select({
			entry: options?.summary
				? skillSummaryProjection()
				: getColumns(skillEntries),
			total: page.total,
		})
		.from(page)
		.innerJoin(skillEntries, eq(skillEntries.id, page.id))
		.orderBy(...orderBy);
	return splitSkillPage(db, whereClause, options, rows);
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
		sql`jsonb_typeof(${skillEntries.files} -> 'scripts/workflow.ts') = 'string'`,
	];
	if (options?.excludeImprovements) {
		conditions.push(
			sql`(${skillEntries.sourceSkillId} IS NULL OR NOT ${improvementTag()})`,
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
	const orderBy = [
		desc(skillEntries.updatedAt),
		desc(skillEntries.revision),
		// id breaks ties so offset pages never repeat or skip a skill.
		desc(skillEntries.id),
	];
	const page = buildSkillPageSubquery(db, whereClause, orderBy, options);
	const rows = await db
		.select({
			entry: {
				id: skillEntries.id,
				tediId: skillEntries.tediId,
				title: skillEntries.title,
				slug: skillEntries.slug,
				description: skillEntries.description,
				revision: skillEntries.revision,
				lifecycleState: skillEntries.lifecycleState,
				updatedAt: skillEntries.updatedAt,
			},
			total: page.total,
		})
		.from(page)
		.innerJoin(skillEntries, eq(skillEntries.id, page.id))
		.orderBy(...orderBy);
	return splitSkillPage(db, whereClause, options, rows);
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
	const orderBy = [
		desc(skillEntries.successCount),
		desc(skillEntries.updatedAt),
		desc(skillEntries.id),
	];
	const page = buildSkillPageSubquery(db, whereClause, orderBy, options);
	const rows = await db
		.select({ entry: getColumns(skillEntries), total: page.total })
		.from(page)
		.innerJoin(skillEntries, eq(skillEntries.id, page.id))
		.orderBy(...orderBy);
	return splitSkillPage(db, whereClause, options, rows);
}
