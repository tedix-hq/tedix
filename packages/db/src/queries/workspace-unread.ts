/**
 * What a person has and has not seen in a workspace.
 *
 * Storage is one small row per person per workspace (a read marker in
 * `user_configs`), never a row per message. What is new is read from the
 * workspace activity feed: every row above the marker's sequence number. All
 * reads here are bounded by an index and a limit.
 */

import {
	and,
	asc,
	desc,
	eq,
	gt,
	inArray,
	notInArray,
	type SQL,
	sql,
} from "drizzle-orm";
import { announceUnreadChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { userConfigs } from "../schema-pg/tables/organizations";
import {
	workspaceActivity,
	workspaceFeedCursors,
	workspaceFeedLedger,
} from "../schema-pg/tables/workspaces";
import { batchNonEmpty } from "../utils/batch";
import { buildUpsertUserConfigStatement } from "./user-configs";
import { pgTextArray } from "../core-store/pg-sql";

/**
 * Everything at or below `floor` is read. All chat is also read up to `chat`,
 * one conversation up to its entry in `chats`, and one file up to its entry
 * in `files`.
 */
export interface WorkspaceReadMarker {
	floor: number;
	chat: number;
	chats: Record<string, number>;
	files: Record<string, number>;
	/** Exact chat positions and per-file bounds for routine Inbox updates. */
	inboxReads?: Record<string, number>;
	/** Null until a workspace tracked only for a followed file is first visited. */
	defaultsAfter?: number | null;
}

export interface WorkspaceUnreadScope {
	organizationId: string;
	userId: string;
}

/** Most workspaces one person's unread summary looks at. */
export const WORKSPACE_READ_MARKER_LIMIT = 200;
/** Most files, and most conversations, a marker remembers above its floor. */
const WORKSPACE_READ_MARKER_ENTRY_LIMIT = 200;
/** Most feed rows one unread read looks at per workspace. */
export const WORKSPACE_UNREAD_ROW_LIMIT = 300;

const markerNamespace = (organizationId: string) =>
	`os.unread:${organizationId}`;

function integer(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value >= 0
		? value
		: 0;
}

function positions(value: unknown, above: number): Record<string, number> {
	const result: Record<string, number> = {};
	if (value && typeof value === "object" && !Array.isArray(value)) {
		for (const [id, seq] of Object.entries(value)) {
			const read = integer(seq);
			if (read > above) result[id] = read;
		}
	}
	return result;
}

/** Keep the newest entries; the oldest ones fall back to the floor. */
function newest(
	entries: Record<string, number>,
	above: number,
): Record<string, number> {
	return Object.fromEntries(
		Object.entries(entries)
			.filter(([, seq]) => seq > above)
			.sort((a, b) => b[1] - a[1])
			.slice(0, WORKSPACE_READ_MARKER_ENTRY_LIMIT),
	);
}

/** Stored JSON is data from an earlier write; anything unexpected reads as zero. */
export function parseWorkspaceReadMarker(value: unknown): WorkspaceReadMarker {
	const record =
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const floor = integer(record.floor);
	const chat = Math.max(integer(record.chat), floor);
	return {
		floor,
		chat,
		chats: positions(record.chats, chat),
		files: positions(record.files, floor),
		...(record.inboxReads !== undefined && {
			inboxReads: positions(record.inboxReads, floor),
		}),
		...(record.defaultsAfter !== undefined && {
			defaultsAfter:
				record.defaultsAfter === null ? null : integer(record.defaultsAfter),
		}),
	};
}

function workspaceReadMarkerRows(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
) {
	return (
		db
			.select({
				key: userConfigs.key,
				value: userConfigs.value,
				updatedAt: userConfigs.updatedAt,
			})
			.from(userConfigs)
			.where(
				and(
					eq(userConfigs.userId, scope.userId),
					eq(userConfigs.namespace, markerNamespace(scope.organizationId)),
				),
			)
			// Past the limit, keep the workspaces the person read most recently,
			// not whichever ids happen to sort first.
			.orderBy(desc(userConfigs.updatedAt), asc(userConfigs.key))
			.limit(WORKSPACE_READ_MARKER_LIMIT)
	);
}

export async function listWorkspaceReadMarkers(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
): Promise<Map<string, WorkspaceReadMarker>> {
	const rows = await workspaceReadMarkerRows(db, scope);
	return new Map(
		rows.map((row) => [row.key, parseWorkspaceReadMarker(row.value)]),
	);
}

/** Read the bounded marker window and its feed positions in one statement. */
export async function listWorkspaceReadMarkersWithPositions(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
) {
	const markers = workspaceReadMarkerRows(db, scope).as("markers");
	const rows = await db
		.select({
			workspaceId: markers.key,
			value: markers.value,
			lastSeq: workspaceFeedCursors.lastSeq,
		})
		.from(markers)
		.leftJoin(
			workspaceFeedCursors,
			and(
				eq(workspaceFeedCursors.workspaceId, markers.key),
				eq(workspaceFeedCursors.organizationId, scope.organizationId),
			),
		)
		.orderBy(desc(markers.updatedAt), asc(markers.key));
	return rows.map(({ workspaceId, value, lastSeq }) => ({
		workspaceId,
		marker: parseWorkspaceReadMarker(value),
		lastSeq: lastSeq ?? 0,
	}));
}

export async function getWorkspaceReadMarker(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	workspaceId: string,
): Promise<WorkspaceReadMarker | null> {
	const [row] = await db
		.select({ value: userConfigs.value })
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, markerNamespace(scope.organizationId)),
				eq(userConfigs.key, workspaceId),
			),
		)
		.limit(1);
	return row ? parseWorkspaceReadMarker(row.value) : null;
}

function buildSaveWorkspaceReadMarkerStatement(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	workspaceId: string,
	marker: WorkspaceReadMarker,
	onlyIfMissing = false,
) {
	const chat = Math.max(marker.chat, marker.floor);
	return buildUpsertUserConfigStatement(
		db,
		{
			userId: scope.userId,
			namespace: markerNamespace(scope.organizationId),
			key: workspaceId,
			value: {
				floor: marker.floor,
				chat,
				chats: newest(marker.chats, chat),
				files: newest(marker.files, marker.floor),
				...(marker.defaultsAfter !== undefined && {
					defaultsAfter: marker.defaultsAfter,
				}),
			},
		},
		sql`excluded.value || jsonb_strip_nulls(jsonb_build_object(
			'inboxReads', ${userConfigs.value}->'inboxReads'
		))`,
		onlyIfMissing ? sql`false` : undefined,
	);
}

/** Merge concurrent Inbox clicks without changing the workspace or chat baseline. */
export async function saveWorkspaceInboxReads(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	reads: ReadonlyMap<string, Record<string, number>>,
) {
	if (reads.size === 0) return;
	await db.batch(
		batchNonEmpty(
			[...reads]
				.sort(([a], [b]) => a.localeCompare(b))
				.map(([workspaceId, seen]) =>
					db
						.update(userConfigs)
						.set({
							value: sql`jsonb_set(${userConfigs.value}, '{inboxReads}', (
					select coalesce(jsonb_object_agg(key, position), '{}'::jsonb)
					from (
						select key, max(value::bigint) as position
						from (
							select * from jsonb_each_text(coalesce(${userConfigs.value}->'inboxReads', '{}'::jsonb))
							union all
							select * from jsonb_each_text(${sql.param(seen, userConfigs.value)}::jsonb)
						) as seen
						where value::bigint > coalesce((${userConfigs.value}->>'floor')::bigint, 0)
						group by key
						order by position desc
						limit ${WORKSPACE_UNREAD_ROW_LIMIT * 2}
					) as retained
				))`,
						})
						.where(
							and(
								eq(userConfigs.userId, scope.userId),
								eq(
									userConfigs.namespace,
									markerNamespace(scope.organizationId),
								),
								eq(userConfigs.key, workspaceId),
							),
						),
				),
		),
	);
	announceUnreadChange(scope.organizationId, { userId: scope.userId });
}

/** Set the first baseline without overwriting a concurrent visit or read. */
export async function ensureWorkspaceReadMarker(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	workspaceId: string,
	position: number,
) {
	await buildSaveWorkspaceReadMarkerStatement(
		db,
		scope,
		workspaceId,
		{
			floor: position,
			chat: position,
			chats: {},
			files: {},
			defaultsAfter: null,
		},
		true,
	);
}

export async function saveWorkspaceReadMarker(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	workspaceId: string,
	marker: WorkspaceReadMarker,
): Promise<void> {
	await buildSaveWorkspaceReadMarkerStatement(db, scope, workspaceId, marker);
	announceUnreadChange(scope.organizationId, { userId: scope.userId });
}

export async function saveWorkspaceReadMarkers(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	markers: ReadonlyMap<string, WorkspaceReadMarker>,
): Promise<void> {
	if (markers.size === 0) return;
	await db.batch(
		batchNonEmpty(
			Array.from(markers, ([workspaceId, marker]) =>
				buildSaveWorkspaceReadMarkerStatement(db, scope, workspaceId, marker),
			),
		),
	);
	announceUnreadChange(scope.organizationId, { userId: scope.userId });
}

/** Whether the person has ever opened one of these workspaces, so it can hold something unread for them. */
export async function hasWorkspaceReadMarker(
	db: DbQueryClient,
	scope: WorkspaceUnreadScope,
	workspaceIds: readonly string[],
): Promise<boolean> {
	if (!workspaceIds.length) return false;
	const rows = await db
		.select({ key: userConfigs.key })
		.from(userConfigs)
		.where(
			and(
				eq(userConfigs.userId, scope.userId),
				eq(userConfigs.namespace, markerNamespace(scope.organizationId)),
				sql`${userConfigs.key} = ANY(${pgTextArray(workspaceIds)}::text[])`,
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** The newest feed sequence number of each workspace that has one. */
export async function listWorkspaceFeedPositions(
	db: DbQueryClient,
	organizationId: string,
	workspaceIds: readonly string[],
): Promise<Map<string, number>> {
	if (!workspaceIds.length) return new Map();
	const rows = await db
		.select({
			workspaceId: workspaceFeedCursors.workspaceId,
			lastSeq: workspaceFeedCursors.lastSeq,
		})
		.from(workspaceFeedCursors)
		.where(
			and(
				eq(workspaceFeedCursors.organizationId, organizationId),
				sql`${workspaceFeedCursors.workspaceId} = ANY(${pgTextArray(workspaceIds)}::text[])`,
			),
		);
	return new Map(rows.map((row) => [row.workspaceId, row.lastSeq]));
}

export interface WorkspaceUnreadFeedRow {
	seq: number;
	kind: "output" | "run";
	entityId: string;
	actorKind: "user" | "tedi" | "external_agent" | "service";
	actorId: string;
	title: string | null;
	occurredAt: string;
	/** JSON `WorkspaceChangeSummary` of a run row; null for a file row. */
	runSummary: string | null;
	readerNotice?: unknown;
}

/**
 * Feed rows above `afterSeq` that someone other than the reader wrote, newest
 * first. Only file and run rows can be unread; memory and artifact rows are
 * left out in SQL.
 */
function buildWorkspaceUnreadFeedStatement(
	db: DbQueryClient,
	params: {
		organizationId: string;
		workspaceId: string | SQL<string>;
		afterSeq: number | SQL<number>;
		/** Every id the reader is recorded under; their own rows are never unread. */
		readerIds: readonly string[];
		/** Return only the reader's own rows instead of everyone else's. */
		own?: boolean;
		/** Leave file rows out. */
		runsOnly?: boolean;
		limit?: number;
	},
) {
	const readerIds = [...new Set(params.readerIds)].slice(0, 4);
	return db
		.select({
			seq: sql<number>`${workspaceActivity.seq}`.as("unread_seq"),
			kind: sql<"output" | "run">`${workspaceActivity.kind}`.as("unread_kind"),
			entityId: sql<string>`${workspaceActivity.entityId}`.as(
				"unread_entity_id",
			),
			actorKind: sql<
				WorkspaceUnreadFeedRow["actorKind"]
			>`${workspaceActivity.actorKind}`.as("unread_actor_kind"),
			actorId: sql<string>`${workspaceActivity.actorId}`.as("unread_actor_id"),
			title: sql<string | null>`${workspaceActivity.title}`.as("unread_title"),
			occurredAt: sql<string>`${workspaceActivity.occurredAt}`.as(
				"unread_occurred_at",
			),
			runSummary: sql<string | null>`CASE WHEN ${workspaceActivity.kind} = 'run'
				THEN ${workspaceFeedLedger.summary} END`.as("unread_run_summary"),
			readerNotice: sql<unknown>`CASE WHEN ${workspaceActivity.kind} = 'output'
				THEN ${workspaceFeedLedger.summary}::jsonb -> 'readerNotice' END`.as(
				"unread_reader_notice",
			),
		})
		.from(workspaceActivity)
		.leftJoin(
			workspaceFeedLedger,
			and(
				eq(workspaceFeedLedger.id, workspaceActivity.id),
				eq(
					workspaceFeedLedger.organizationId,
					workspaceActivity.organizationId,
				),
				eq(workspaceFeedLedger.workspaceId, workspaceActivity.workspaceId),
				eq(workspaceFeedLedger.entityId, workspaceActivity.entityId),
				eq(workspaceFeedLedger.kind, workspaceActivity.kind),
			),
		)
		.where(
			and(
				eq(workspaceActivity.workspaceId, params.workspaceId),
				gt(workspaceActivity.seq, params.afterSeq),
				eq(workspaceActivity.organizationId, params.organizationId),
				params.runsOnly
					? eq(workspaceActivity.kind, "run")
					: // bound-params: the two feed kinds that can be unread
						inArray(workspaceActivity.kind, ["output", "run"]),
				// Filter before the unread limit, so suggestions cannot hide an edit.
				sql`(${workspaceActivity.kind} <> 'output' OR
					${workspaceFeedLedger.summary}::jsonb -> 'suggestionsOnly' IS DISTINCT FROM 'true'::jsonb)`,
				params.own
					? // bound-params: at most four ids of one person
						inArray(workspaceActivity.actorId, readerIds)
					: readerIds.length
						? // bound-params: at most four ids of one person
							notInArray(workspaceActivity.actorId, readerIds)
						: undefined,
			),
		)
		.orderBy(desc(workspaceActivity.seq))
		.limit(
			Math.min(
				Math.max(params.limit ?? WORKSPACE_UNREAD_ROW_LIMIT, 1),
				WORKSPACE_UNREAD_ROW_LIMIT,
			),
		);
}

export async function listWorkspaceUnreadFeed(
	db: DbQueryClient,
	params: Parameters<typeof buildWorkspaceUnreadFeedStatement>[1],
): Promise<WorkspaceUnreadFeedRow[]> {
	return buildWorkspaceUnreadFeedStatement(db, params);
}

/** One statement for several workspaces, each with its own start and row limit. */
export function buildWorkspaceUnreadFeedsStatement(params: {
	db: DbQueryClient;
	organizationId: string;
	readerIds: readonly string[];
	workspaces: ReadonlyArray<{ workspaceId: string; afterSeq: number }>;
}) {
	const feed = buildWorkspaceUnreadFeedStatement(params.db, {
		organizationId: params.organizationId,
		readerIds: params.readerIds,
		workspaceId: sql<string>`asked.workspace_id`,
		afterSeq: sql<number>`asked.after_seq`,
	});
	return sql`SELECT asked.position::int AS "position",
			feed.unread_seq AS "seq", feed.unread_kind AS "kind",
			feed.unread_entity_id AS "entityId", feed.unread_actor_kind AS "actorKind",
			feed.unread_actor_id AS "actorId", feed.unread_title AS "title",
			feed.unread_occurred_at AS "occurredAt", feed.unread_run_summary AS "runSummary",
			feed.unread_reader_notice AS "readerNotice"
		FROM unnest(
			${pgTextArray(params.workspaces.map((entry) => entry.workspaceId))}::text[],
			${pgTextArray(params.workspaces.map((entry) => String(entry.afterSeq)))}::bigint[]
		) WITH ORDINALITY AS asked(workspace_id, after_seq, position)
		CROSS JOIN LATERAL (${feed.getSQL()}) AS feed
		ORDER BY asked.position, feed.unread_seq DESC`;
}

/** Several workspaces in one read; results keep the order of `workspaces`. */
export async function listWorkspaceUnreadFeeds(
	db: DbQueryClient,
	params: Omit<Parameters<typeof buildWorkspaceUnreadFeedsStatement>[0], "db">,
): Promise<WorkspaceUnreadFeedRow[][]> {
	const feeds = params.workspaces.map((): WorkspaceUnreadFeedRow[] => []);
	if (feeds.length === 0) return feeds;
	const rows = await db.all<WorkspaceUnreadFeedRow & { position: number }>(
		buildWorkspaceUnreadFeedsStatement({ db, ...params }),
	);
	for (const { position, ...row } of rows) feeds[position - 1]?.push(row);
	return feeds;
}
