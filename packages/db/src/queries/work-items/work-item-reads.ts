import { workRunBlockWait } from "./run-block-waits";
import { workUndatedDeferralWait } from "./deferral";
import { workHasUnresolvedHumanInteraction } from "./human-wait";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	byteOrderedText,
	containsText,
	coreStore,
	jsonRead,
	sqliteIndexHint,
} from "../../core-store/dialect";
import {
	laneDispatchHasNoSettledResult,
	laneRetryBackoff,
	laneRetryGrants,
	workAttemptLimitAvailable,
} from "./attempt-limit";
import {
	dependencyBlocks,
	landedResultHolds,
	workWaitsForChildren,
} from "./dependency-readiness";
import { type WorkExecutorReference } from "@tedix/api-contract/schemas/work-attempts";
import { workExecutorReference } from "@tedix/api-contract/schemas/work-execution";
import { INTERNAL_WORK_PURPOSE_CONTEXTS } from "@tedix/api-contract/schemas/work-purpose-context";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lte,
	lt,
	ne,
	notExists,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbQueryClient } from "../../query-client";
import { projects } from "../../schema/projects";
import { workCaseItems } from "../../schema/work-factory";
import {
	type WorkItem,
	type WorkItemClass,
	type WorkItemKind,
	type WorkItemPriority,
	workAttempts,
	workItemOrgCounts,
	workItemRelations,
	workItems,
	workItemStoredColumns,
} from "../../schema/work-items";
import { selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";

export async function getWorkItemById(
	db: DbQueryClient,
	workItemId: string,
	orgId?: string,
): Promise<WorkItem | null> {
	const storeWorkItems = coreTable(db, workItems);
	const row =
		(
			await db
				.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.id, workItemId),
						orgId ? eq(storeWorkItems.orgId, orgId) : undefined,
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}

export async function getWorkItemsByIds(
	db: DbQueryClient,
	params: { orgId: string; ids: string[] },
): Promise<WorkItem[]> {
	const storeWorkItems = coreTable(db, workItems);
	if (!params.ids.length) return [];
	const rows = await db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				anyIds(db, storeWorkItems.id, params.ids),
			),
		);
	return rows.map(normalizeWorkItemRow);
}

/** Resolve the idempotency key used by Home and other durable producers. */
export async function getWorkItemBySourceIntentId(
	db: DbQueryClient,
	params: { orgId: string; sourceIntentId: string },
): Promise<WorkItem | null> {
	const storeWorkItems = coreTable(db, workItems);
	const row =
		(
			await db
				.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.orgId, params.orgId),
						eq(storeWorkItems.sourceIntentId, params.sourceIntentId),
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}

export interface ListWorkItemsOptions {
	orgId: string;
	projectId?: string | null;
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	workKind?: WorkItemKind;
	limit?: number;
}

export async function listWorkItems(
	db: DbQueryClient,
	options: ListWorkItemsOptions,
): Promise<WorkItem[]> {
	const storeWorkItems = coreTable(db, workItems);
	const rows = await db
		.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, options.orgId),
				options.projectId === undefined
					? undefined
					: options.projectId === null
						? isNull(storeWorkItems.projectId)
						: eq(storeWorkItems.projectId, options.projectId),
				options.parentWorkItemId === undefined
					? undefined
					: options.parentWorkItemId === null
						? isNull(storeWorkItems.parentWorkItemId)
						: eq(storeWorkItems.parentWorkItemId, options.parentWorkItemId),
				options.disposition
					? eq(storeWorkItems.disposition, options.disposition)
					: undefined,
				options.workKind
					? eq(storeWorkItems.workKind, options.workKind)
					: undefined,
			),
		)
		.orderBy(desc(storeWorkItems.createdAt))
		.limit(options.limit ?? 100);
	return rows.map(normalizeWorkItemRow);
}

function workItemIdStartsWith(db: DbQueryClient, prefix: string) {
	const id = byteOrderedText(db, coreTable(db, workItems).id);
	// This range requires byte ordering. A locale can sort ':' before '9'.
	const last = prefix.charCodeAt(prefix.length - 1);
	const end = prefix.slice(0, -1) + String.fromCharCode(last + 1);
	return and(gte(id, prefix), lt(id, end));
}

const FULL_UUID_PATTERN =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function normalizeWorkItemShortIds(
	shortIds: readonly string[],
): string[] {
	return [...new Set(shortIds.map((id) => id.toLowerCase()))]
		.filter((id) => /^[0-9a-f]{8}$/.test(id))
		.slice(0, 20);
}

export function buildWorkItemTitlesByShortIdsStatement(
	db: DbQueryClient,
	params: { orgId: string; shortIds: readonly string[] },
) {
	const storeWorkItems = coreTable(db, workItems);
	return db
		.select({ id: storeWorkItems.id, title: storeWorkItems.title })
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				or(...params.shortIds.map((id) => workItemIdStartsWith(db, id))),
			),
		)
		.limit(params.shortIds.length * 2);
}

export function matchWorkItemTitlesByShortIds(
	shortIds: readonly string[],
	rows: ReadonlyArray<{ id: string; title: string }>,
): Array<{ shortId: string; title: string }> {
	return shortIds.flatMap((shortId) => {
		const [match, ...others] = rows.filter((row) => row.id.startsWith(shortId));
		return match && !others.length ? [{ shortId, title: match.title }] : [];
	});
}

/**
 * Titles for 8-character short ids quoted in text. A short id that matches
 * no Work Item, or more than one, is left out.
 */
export async function listWorkItemTitlesByShortIds(
	db: DbQueryClient,
	params: { orgId: string; shortIds: readonly string[] },
): Promise<Array<{ shortId: string; title: string }>> {
	const shortIds = normalizeWorkItemShortIds(params.shortIds);
	if (!shortIds.length) return [];
	const rows = await buildWorkItemTitlesByShortIdsStatement(db, {
		orgId: params.orgId,
		shortIds,
	});
	return matchWorkItemTitlesByShortIds(shortIds, rows);
}

export interface ListWorkItemsPageOptions {
	orgId: string;
	executor?: string | string[];
	executorType?: WorkExecutorReference["type"];
	dispatchReadyOnly?: boolean;
	/** The instant `dispatchReadyOnly` compares start dates with; defaults to now. */
	now?: string;
	projectId?: string | null;
	/** Leave out one project's rows before counting and paging. */
	excludeProjectId?: string;
	epicId?: string;
	workItemIds?: readonly string[];
	parentWorkItemId?: string | null;
	disposition?: WorkItem["disposition"];
	/** Leave out rows with this disposition, e.g. proposals still in triage. */
	excludeDisposition?: WorkItem["disposition"];
	openOnly?: boolean;
	withoutWorkGroup?: boolean;
	goalId?: string;
	workKind?: WorkItemKind;
	objectiveId?: string;
	workClass?: WorkItemClass;
	/** Exact accountable owner identity, of any owner type. */
	accountableOwnerId?: string;
	/** true: only rows with an objective; false: only rows without one. */
	objectiveLinked?: boolean;
	/** Lowercase id fragment (6-36 chars of `[0-9a-f-]`), matched in SQL. */
	idPrefix?: string;
	/** Case-insensitive title substring; LIKE wildcards stay literal. */
	titleContains?: string;
	searchText?: string;
	/** Exactly this priority. */
	priority?: WorkItemPriority;
	/**
	 * Exclude records with metadata.agentSession or a metadata.purposeContext
	 * in `INTERNAL_WORK_PURPOSE_CONTEXTS` before pagination. This coarse prefilter
	 * is not authorization or a complete customer-visibility decision.
	 */
	customerVisiblePreFilter?: boolean;
	/** Critical or high priority, or own due date or deadline no later than this instant. */
	mattersThrough?: string;
	/** Only work marked as unfiled that still has no project. */
	needsProject?: boolean;
	/** Accepted Work handed in for this user's approval. */
	awaitingApprovalBy?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or after this instant. */
	changedSince?: string;
	/** Keep rows whose last change (updated_at, else created_at) is at or before this instant. */
	changedUntil?: string;
	openOrFinishedSince?: string;
	sortBy?: "completion";
	limit?: number;
	offset?: number;
}

export interface ListWorkItemsPageResult {
	data: Array<WorkItem & { attemptGrantCount?: number }>;
	/** Exact `COUNT(*)` over the filtered set — never a window size. */
	total: number;
}

function titleSubstringFilter(
	db: DbQueryClient,
	titleContains: string | undefined,
) {
	const items = coreTable(db, workItems);
	if (!titleContains) return undefined;
	// MATCH phrases escape quotes, not LIKE wildcards, and have no D1 LIKE
	// length cap. Trigrams cannot find strings shorter than three code points.
	const indexed =
		[...titleContains].length >= 3 && !titleContains.includes("\0");
	return and(
		indexed && coreStore(db) === "d1"
			? sql`${items}.rowid IN (SELECT rowid FROM work_item_title_search WHERE work_item_title_search MATCH ${`"${titleContains.replaceAll('"', '""')}"`})`
			: undefined,
		// Keep SQLite's existing lower/instr semantics, including literal % and _.
		coreStore(db) === "d1"
			? containsText(db, sql`lower(${items.title})`, titleContains)
			: sql`translate(${items.title}, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') LIKE ${`%${titleContains.replace(/[\\%_]/g, "\\$&")}%`} ESCAPE '\\'`,
	);
}

const searchWords = (query: string) => query.match(/[\p{L}\p{N}]+/gu);

// A title matches every query word in any order. A long description holds
// most common words, so it matches only the query as a phrase.
function workTextMatch(
	db: DbQueryClient,
	words: string[],
	fields: "title" | "any",
) {
	const items = coreTable(db, workItems);
	if (coreStore(db) === "d1") {
		const terms = words.map((word) => `"${word}"`).join(" AND ");
		const match =
			fields === "title"
				? `title : (${terms})`
				: `title : (${terms}) OR description : "${words.join(" ")}"`;
		return sql`${items}.rowid IN (
			SELECT rowid FROM work_item_text_search
			WHERE work_item_text_search MATCH ${match}
		)`;
	}
	// Match the expressions in the Postgres text search indexes.
	const title = sql`to_tsvector('simple', regexp_replace(${items.title}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${words.join(" & ")})`;
	if (fields === "title") return title;
	return or(
		title,
		sql`to_tsvector('simple', regexp_replace(${items.description}, '[^[:alnum:]]+', ' ', 'g')) @@ to_tsquery('simple', ${words.join(" <-> ")})`,
	);
}

function workTextFilter(db: DbQueryClient, query: string | undefined) {
	if (query === undefined) return undefined;
	const words = searchWords(query);
	if (!words) return sql`false`;
	return workTextMatch(db, words, "any");
}

/** Title matches sort ahead of description-only matches. */
function workTitleRank(db: DbQueryClient, query: string | undefined) {
	const words = query === undefined ? null : searchWords(query);
	if (!words) return [];
	return [
		sql`CASE WHEN ${workTextMatch(db, words, "title")} THEN 0 ELSE 1 END`,
	];
}

/**
 * One board page with EVERY filter applied in SQL and an exact count.
 *
 * The predecessor read a fixed 1,000-row window and then filtered and paged it
 * in memory, so `total` reported the window size, `idPrefix` could not see a row
 * older than the newest 1,000 of its disposition, and every count was a
 * count-within-the-window. It lied coherently, which is why two remediation
 * cohorts were sized 9x and 13x too small before anyone noticed. Nothing here
 * may reintroduce a prefetch: the ORDER BY carries `id` as a deterministic
 * tie-break so offset pages stay stable across equal `created_at` values.
 */
export async function listWorkItemsPage(
	db: DbQueryClient,
	options: ListWorkItemsPageOptions,
): Promise<ListWorkItemsPageResult> {
	const storeWorkItems = coreTable(db, workItems);
	const storeWorkItemOrgCounts = coreTable(db, workItemOrgCounts);
	const storeProjects = coreTable(db, projects);
	const relation = alias(coreTable(db, workItemRelations), "relation");
	const blocker = alias(storeWorkItems, "blocker");
	const liveAttempt = alias(coreTable(db, workAttempts), "live_attempt");
	const caseItems = coreTable(db, workCaseItems);
	const limit = Math.min(Math.max(Math.trunc(options.limit ?? 50), 1), 100);
	const offset = Math.max(Math.trunc(options.offset ?? 0), 0);
	const idPrefix = options.idPrefix?.trim().toLowerCase();
	const dispatchNow = options.now ?? new Date().toISOString();
	const titleContains = options.titleContains?.toLowerCase();
	const executors = Array.isArray(options.executor)
		? options.executor
		: options.executor
			? [options.executor]
			: undefined;
	if (executors && (executors.length < 1 || executors.length > 10))
		throw new Error("Executor filter requires between 1 and 10 values");
	// Accepted Work no one assigned is the default lane's: an any-local filter
	// lists it, so older backlog and every kind reaches a lane without a rewrite.
	const defaultLane =
		options.dispatchReadyOnly === true &&
		!options.executorType &&
		executors?.includes("any-local") === true;
	const executorLess = and(
		eq(storeWorkItems.disposition, "accepted"),
		isNull(storeWorkItems.executorType),
		isNull(storeWorkItems.executorId),
		isNull(storeWorkItems.dispatchState),
	);
	const filters = [
		options.workItemIds
			? anyIds(db, storeWorkItems.id, options.workItemIds)
			: undefined,
		options.epicId
			? exists(
					db
						.select({ one: sql`1` })
						.from(caseItems)
						.where(
							and(
								eq(caseItems.orgId, options.orgId),
								eq(caseItems.caseId, options.epicId),
								eq(caseItems.workItemId, storeWorkItems.id),
							),
						),
				)
			: undefined,
		options.projectId === undefined
			? undefined
			: options.projectId === null
				? isNull(storeWorkItems.projectId)
				: options.workItemIds
					? sql`${sqliteIndexHint(db, storeWorkItems.projectId)} = ${options.projectId}`
					: eq(storeWorkItems.projectId, options.projectId),
		options.excludeProjectId
			? or(
					isNull(storeWorkItems.projectId),
					ne(storeWorkItems.projectId, options.excludeProjectId),
				)
			: undefined,
		options.parentWorkItemId === undefined
			? undefined
			: options.parentWorkItemId === null
				? isNull(storeWorkItems.parentWorkItemId)
				: eq(storeWorkItems.parentWorkItemId, options.parentWorkItemId),
		options.disposition
			? eq(storeWorkItems.disposition, options.disposition)
			: undefined,
		options.excludeDisposition
			? ne(storeWorkItems.disposition, options.excludeDisposition)
			: undefined,
		options.openOnly
			? inArray(storeWorkItems.disposition, ["proposed", "accepted"])
			: undefined,
		options.withoutWorkGroup
			? notExists(
					db
						.select({ one: sql`1` })
						.from(caseItems)
						.where(
							and(
								eq(caseItems.orgId, storeWorkItems.orgId),
								eq(caseItems.workItemId, storeWorkItems.id),
							),
						),
				)
			: undefined,
		options.goalId
			? or(
					eq(storeWorkItems.objectiveId, options.goalId),
					exists(
						db
							.select({ one: sql`1` })
							.from(storeProjects)
							.where(
								and(
									eq(storeProjects.orgId, storeWorkItems.orgId),
									eq(storeProjects.id, storeWorkItems.projectId),
									eq(storeProjects.objectiveId, options.goalId),
								),
							),
					),
				)
			: undefined,
		// One clause per executor, each on type and id, so a type filter keeps
		// the shape the dispatch index already serves.
		executors
			? or(
					defaultLane ? executorLess : undefined,
					...executors.map((executor) => {
						if (options.executorType)
							return and(
								eq(storeWorkItems.executorType, options.executorType),
								eq(storeWorkItems.executorId, executor),
							);
						const reference = workExecutorReference(executor);
						if (executor === "human" || executor === "tedi")
							return eq(storeWorkItems.executorType, reference.type);
						return and(
							eq(storeWorkItems.executorType, reference.type),
							eq(storeWorkItems.executorId, reference.id),
						);
					}),
				)
			: options.executorType
				? eq(storeWorkItems.executorType, options.executorType)
				: undefined,
		options.dispatchReadyOnly
			? defaultLane
				? or(sql`${storeWorkItems.dispatchState} = 'ready'`, executorLess)
				: sql`${storeWorkItems.dispatchState} = 'ready'`
			: undefined,
		options.dispatchReadyOnly
			? and(
					isNull(storeWorkItems.handedInAt),
					workAttemptLimitAvailable(db),
					sql`${laneRetryBackoff(db, dispatchNow)} IS NULL`,
					laneDispatchHasNoSettledResult(db),
					sql`NOT ${landedResultHolds(db, storeWorkItems.orgId, storeWorkItems.id)}`,
					sql`NOT ${workWaitsForChildren(db, storeWorkItems)}`,
				)
			: undefined,
		options.dispatchReadyOnly
			? and(
					sql`${workRunBlockWait(db, dispatchNow)} IS NULL`,
					sql`${workUndatedDeferralWait(db)} IS NULL`,
				)
			: undefined,
		options.dispatchReadyOnly
			? notExists(
					db
						.select({ one: sql`1` })
						.from(relation)
						.innerJoin(
							blocker,
							and(
								eq(blocker.orgId, relation.orgId),
								eq(blocker.id, relation.fromWorkItemId),
							),
						)
						.where(
							and(
								eq(relation.orgId, storeWorkItems.orgId),
								eq(relation.toWorkItemId, storeWorkItems.id),
								eq(relation.relationType, "blocks").inlineParams(),
								dependencyBlocks(
									db,
									{
										orgId: relation.orgId,
										fromId: relation.fromWorkItemId,
										toId: relation.toWorkItemId,
										metadata: relation.metadata,
									},
									blocker,
								),
							),
						),
				)
			: undefined,
		// An unexpired Attempt owns the Work; admission answers already_running.
		options.dispatchReadyOnly
			? notExists(
					db
						.select({ one: sql`1` })
						.from(liveAttempt)
						.where(
							and(
								eq(liveAttempt.orgId, storeWorkItems.orgId),
								eq(liveAttempt.workItemId, storeWorkItems.id),
								inArray(liveAttempt.runtimeState, [
									"queued",
									"running",
									"waiting",
									"retrying",
								]).inlineParams(),
								gt(liveAttempt.expiresAt, dispatchNow),
							),
						),
				)
			: undefined,
		options.dispatchReadyOnly
			? sql`NOT ${workHasUnresolvedHumanInteraction(db, dispatchNow)}`
			: undefined,
		// Work whose start date is still ahead is not offered to a runner.
		options.dispatchReadyOnly
			? or(
					isNull(storeWorkItems.startAt),
					lte(storeWorkItems.startAt, dispatchNow),
				)
			: undefined,
		options.workKind
			? eq(storeWorkItems.workKind, options.workKind)
			: undefined,
		options.objectiveId
			? eq(storeWorkItems.objectiveId, options.objectiveId)
			: undefined,
		options.workClass
			? eq(storeWorkItems.workClass, options.workClass)
			: undefined,
		// The org's dominant owner otherwise fills every page, so an owner's
		// items must be selected before paging, not filtered from a page.
		options.accountableOwnerId
			? eq(storeWorkItems.accountableOwnerId, options.accountableOwnerId)
			: undefined,
		options.objectiveLinked === undefined
			? undefined
			: options.objectiveLinked
				? isNotNull(storeWorkItems.objectiveId)
				: isNull(storeWorkItems.objectiveId),
		// A complete id is an exact primary-key lookup; anything shorter is an
		// index-backed range over the prefix. Neither depends on the row's age.
		idPrefix
			? FULL_UUID_PATTERN.test(idPrefix)
				? eq(storeWorkItems.id, idPrefix)
				: workItemIdStartsWith(db, idPrefix)
			: undefined,
		titleSubstringFilter(db, titleContains),
		workTextFilter(db, options.searchText),
		options.priority
			? eq(storeWorkItems.priority, options.priority)
			: undefined,
		options.customerVisiblePreFilter
			? and(
					sql`${jsonRead(db, storeWorkItems.metadata, ["agentSession"])} IS NULL`,
					or(
						sql`${jsonRead(db, storeWorkItems.metadata, ["purposeContext"])} IS NULL`,
						notInArray(
							sql`${jsonRead(db, storeWorkItems.metadata, ["purposeContext"])}`,
							[...INTERNAL_WORK_PURPOSE_CONTEXTS],
						),
					),
				)
			: undefined,
		options.mattersThrough
			? or(
					inArray(storeWorkItems.priority, ["urgent", "high"]),
					and(
						isNotNull(storeWorkItems.deadline),
						lte(storeWorkItems.deadline, options.mattersThrough),
					),
					and(
						isNotNull(storeWorkItems.dueDate),
						lte(storeWorkItems.dueDate, options.mattersThrough),
					),
				)
			: undefined,
		options.needsProject
			? and(
					isNull(storeWorkItems.projectId),
					sql`${jsonRead(db, storeWorkItems.metadata, ["needsProject"], "boolean")} = ${coreStore(db) === "d1" ? sql`1` : sql`true`}`,
				)
			: undefined,
		options.awaitingApprovalBy
			? and(
					eq(storeWorkItems.disposition, "accepted"),
					isNotNull(storeWorkItems.handedInAt),
					eq(storeWorkItems.reviewPolicy, "approval"),
					eq(storeWorkItems.reviewerType, "user"),
					eq(storeWorkItems.reviewerId, options.awaitingApprovalBy),
				)
			: undefined,
		// A never-updated row's last change is its creation.
		options.changedSince
			? gte(
					sql`COALESCE(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
					options.changedSince,
				)
			: undefined,
		options.changedUntil
			? lte(
					sql`COALESCE(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
					options.changedUntil,
				)
			: undefined,
		options.openOrFinishedSince
			? or(
					inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
					and(
						eq(storeWorkItems.disposition, "completed"),
						gte(
							sql`COALESCE(${storeWorkItems.completedAt}, ${storeWorkItems.landedAt})`,
							options.openOrFinishedSince,
						),
					),
				)
			: undefined,
	];
	// Drive D1 search and targeted refresh from the requested row IDs.
	const orgFilter =
		(options.searchText !== undefined || options.workItemIds) &&
		coreStore(db) === "d1"
			? sql`${sqliteIndexHint(db, storeWorkItems.orgId)} = ${options.orgId}`
			: eq(storeWorkItems.orgId, options.orgId);
	const where = and(orgFilter, ...filters);
	// Priority precedes the existing source, due-date and age ordering.
	const listOrder = options.dispatchReadyOnly
		? [
				sql`CASE ${storeWorkItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
				sql`coalesce(${jsonRead(db, storeWorkItems.metadata, ["source"])}, '') NOT IN ('tedi.start_agent_run', 'os.workspace.start_run')`,
				sql`${storeWorkItems.dueDate} IS NULL`,
				asc(storeWorkItems.dueDate),
				asc(storeWorkItems.createdAt),
				asc(storeWorkItems.id),
			]
		: options.sortBy === "completion"
			? [
					sql`COALESCE(${storeWorkItems.completedAt}, ${storeWorkItems.landedAt}, ${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt}) DESC`,
					desc(storeWorkItems.id),
				]
			: [
					...workTitleRank(db, options.searchText),
					sql`CASE ${storeWorkItems.priority} WHEN 'urgent' THEN 0 WHEN 'high' THEN 1 WHEN 'normal' THEN 2 ELSE 3 END`,
					desc(storeWorkItems.createdAt),
					desc(storeWorkItems.id),
				];
	const filtered = filters.some((filter) => filter !== undefined);
	// Triggers keep the unfiltered total in one row. Read it in the page
	// statement so the total and the IDs share a snapshot and a round trip.
	const orgCount = db
		.select({ total: storeWorkItemOrgCounts.total })
		.from(storeWorkItemOrgCounts)
		.where(eq(storeWorkItemOrgCounts.orgId, options.orgId));
	// A filtered page carries its exact total in a windowed count over the
	// matching set, computed before LIMIT/OFFSET: the page and the count used
	// to run the same scan as two statements (each read ~34,000 rows per call
	// on Postgres, 29 Nov 2026). The windowed form reads the set once; only an
	// out-of-range page returns no row to carry it and pays a second count.
	// Keep descriptions, metadata and contracts out of the window and sort.
	// Fetch the stored columns only for the IDs on this page.
	const page = db
		.select({
			id: storeWorkItems.id,
			pageTotal: (filtered
				? sql<number>`count(*) over ()`
				: sql<number>`(${orgCount})`
			)
				.mapWith(Number)
				.as("page_total"),
		})
		.from(storeWorkItems)
		.where(where)
		.orderBy(...listOrder)
		.limit(limit)
		.offset(offset)
		.as("page");
	const rows = await db
		.select({
			...selectedStoredColumns(db, workItems, workItemStoredColumns),
			pageTotal: page.pageTotal,
			...(options.dispatchReadyOnly
				? {
						attemptGrantCount: laneRetryGrants(db)
							.mapWith(Number)
							.as("attempt_grant_count"),
					}
				: {}),
		})
		.from(page)
		.innerJoin(storeWorkItems, eq(storeWorkItems.id, page.id))
		.orderBy(...listOrder);
	let total = Number(rows[0]?.pageTotal ?? 0);
	if (rows.length === 0 && offset > 0) {
		const [counted] = await (filtered
			? db
					.select({ total: sql<number>`count(*)` })
					.from(storeWorkItems)
					.where(where)
			: orgCount);
		total = Number(counted?.total ?? 0);
	}
	return {
		data: rows.map((row) => {
			const { pageTotal: _pageTotal, attemptGrantCount, ...item } = row;
			return {
				...normalizeWorkItemRow(
					defaultLane && !item.executorType && !item.executorId
						? {
								...item,
								executorType: "external_agent",
								executorId: "any-local",
							}
						: item,
				),
				...(attemptGrantCount === undefined ? {} : { attemptGrantCount }),
			};
		}),
		total,
	};
}

/**
 * Open Work (proposed or accepted) across a set of projects: the most
 * recently updated items, and an exact open count per project. One batch;
 * the project filter uses the org/project/disposition index.
 */
export async function listOpenWorkItemsAcrossProjects(
	db: DbQueryClient,
	params: {
		orgId: string;
		projectIds: string[];
		titleContains?: string;
		limit?: number;
	},
) {
	const storeWorkItems = coreTable(db, workItems);
	if (params.projectIds.length === 0) return { items: [], counts: [] };
	if (params.projectIds.length > 80)
		throw new Error("At most 80 projects at once");
	const limit = Math.min(Math.max(Math.trunc(params.limit ?? 30), 1), 100);
	const titleContains = params.titleContains?.toLowerCase();
	const where = and(
		eq(storeWorkItems.orgId, params.orgId),
		// bound-params: at most 80 projects, checked above.
		anyIds(db, storeWorkItems.projectId, params.projectIds),
		inArray(storeWorkItems.disposition, ["proposed", "accepted"]),
		titleSubstringFilter(db, titleContains),
	);
	const [rows, counts] = await db.batch([
		db
			.select(selectedStoredColumns(db, workItems, workItemStoredColumns))
			.from(storeWorkItems)
			.where(where)
			.orderBy(
				desc(
					sql`coalesce(${storeWorkItems.updatedAt}, ${storeWorkItems.createdAt})`,
				),
				desc(storeWorkItems.id),
			)
			.limit(limit),
		db
			.select({
				countProjectId: storeWorkItems.projectId,
				openCount: sql<number>`count(*)`,
			})
			.from(storeWorkItems)
			.where(where)
			.groupBy(storeWorkItems.projectId),
	]);
	return {
		items: rows.map(normalizeWorkItemRow),
		counts: counts.map((row) => ({
			projectId: row.countProjectId as string,
			open: Number(row.openCount),
		})),
	};
}
