/**
 * Org-level reads over the workspace change projections. Nothing here
 * touches a workspace object or the workspace-scoped source tables.
 */

import {
	and,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { WorkspaceChangeKind } from "@tedix/api-contract/schemas/workspace-feed";
import type { OsOutputMakerFilter } from "@tedix/api-contract/schemas/os-workspaces";
import {
	searchRecovery,
	searchRecoveryPattern,
	searchWords,
} from "@tedix/api-contract/utils/search-words";
import { anyIds, containsWords, pgTextArray } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { users } from "../../schema-pg/tables/organizations";
import { tedis } from "../../schema-pg/tables/tedis";
import {
	osShareLinkInvitees,
	osShareLinks,
	osWorkspaces,
	osWorkspaceResources as uploadedFile,
	type WorkspaceActivityRow,
	type WorkspaceOutputIndexRow,
	workspaceActivity,
	workspaceFeedLedger,
	workspaceOutputDeletions,
	workspaceOutputIndex,
} from "../../schema-pg/tables/workspaces";
import { prefixedColumns } from "../../utils/select";
import { isMember } from "../member-subject";
import {
	type OsWorkspaceViewer,
	osWorkspaceChildVisibleToPredicate,
} from "../os-workspaces/workspaces";
import * as outputIndexRead from "./output-index-read";
import { lockWorkspaceOutputProjection } from "./output-deletion-lock";
import { osWorkspaceDisplayName } from "../os-workspaces/display-name";
import { deleteOutputCommentsStatement } from "../output-comments";

// Keep the existing read.ts exports while the sibling owns the queries.
export const getWorkspaceOutputIndexCurrent: typeof outputIndexRead.getWorkspaceOutputIndexCurrent =
	(db, params) => outputIndexRead.getWorkspaceOutputIndexCurrent(db, params);

export const getWorkspaceOutputIndexRevision: typeof outputIndexRead.getWorkspaceOutputIndexRevision =
	(db, params) => outputIndexRead.getWorkspaceOutputIndexRevision(db, params);

export const getWorkspaceOutputLocation: typeof outputIndexRead.getWorkspaceOutputLocation =
	(db, params) => outputIndexRead.getWorkspaceOutputLocation(db, params);

export const listWorkspaceOutputLocations: typeof outputIndexRead.listWorkspaceOutputLocations =
	(db, params) => outputIndexRead.listWorkspaceOutputLocations(db, params);

export const listWorkspaceOutputIndexRevisionAccess: typeof outputIndexRead.listWorkspaceOutputIndexRevisionAccess =
	(db, params) =>
		outputIndexRead.listWorkspaceOutputIndexRevisionAccess(db, params);

export const listWorkspaceOutputIndexCurrentAccess: typeof outputIndexRead.listWorkspaceOutputIndexCurrentAccess =
	(db, params) =>
		outputIndexRead.listWorkspaceOutputIndexCurrentAccess(db, params);

export const listWorkspaceOutputIndexSheets: typeof outputIndexRead.listWorkspaceOutputIndexSheets =
	(db, params, limitPerWorkspace = undefined) =>
		outputIndexRead.listWorkspaceOutputIndexSheets(
			db,
			params,
			limitPerWorkspace,
		);

export interface WorkspaceActivityCursor {
	occurredAt: string;
	seq: number;
	id: string;
}

export interface ListWorkspaceActivityOptions {
	workspaceId?: string;
	kinds?: readonly WorkspaceChangeKind[];
	limit?: number;
	/** Return rows strictly older than this keyset position. */
	before?: WorkspaceActivityCursor;
}

export async function listWorkspaceActivity(
	db: DbQueryClient,
	params: { organizationId: string; viewer: OsWorkspaceViewer },
	options: ListWorkspaceActivityOptions = {},
): Promise<WorkspaceActivityRow[]> {
	const conditions = [
		eq(workspaceActivity.organizationId, params.organizationId),
		or(
			eq(workspaceActivity.workspaceId, `org:${params.organizationId}`),
			exists(
				db
					.select({ id: osWorkspaces.id })
					.from(osWorkspaces)
					.where(
						and(
							eq(osWorkspaces.organizationId, params.organizationId),
							eq(osWorkspaces.id, workspaceActivity.workspaceId),
						),
					),
			),
		)!,
		osWorkspaceChildVisibleToPredicate(
			db,
			params.organizationId,
			workspaceActivity.workspaceId,
			params.viewer,
		),
	];
	if (options.workspaceId)
		conditions.push(eq(workspaceActivity.workspaceId, options.workspaceId));
	if (options.kinds && options.kinds.length > 0)
		// bound-params: at most the five WORKSPACE_CHANGE_KINDS values
		conditions.push(inArray(workspaceActivity.kind, [...options.kinds]));
	if (options.before) {
		conditions.push(
			or(
				lt(workspaceActivity.occurredAt, options.before.occurredAt),
				and(
					eq(workspaceActivity.occurredAt, options.before.occurredAt),
					or(
						lt(workspaceActivity.seq, options.before.seq),
						and(
							eq(workspaceActivity.seq, options.before.seq),
							lt(workspaceActivity.id, options.before.id),
						),
					),
				),
			)!,
		);
	}
	return db
		.select()
		.from(workspaceActivity)
		.where(and(...conditions))
		.orderBy(
			desc(workspaceActivity.occurredAt),
			desc(workspaceActivity.seq),
			desc(workspaceActivity.id),
		)
		.limit(Math.min(Math.max(options.limit ?? 50, 1), 500));
}

export interface WorkspaceOutputLibraryRow {
	index: Omit<
		WorkspaceOutputIndexRow,
		"bodySearchText" | "sheetCells" | "sheetCellIndexVersion"
	>;
	cellLocation?: string;
	needsCellIndex?: boolean;
	searchExact?: boolean;
	formerTitle?: string;
	uploadedFile: { name: string; metadata: string } | null;
	workspace: { id: string; name: string; status: string } | null;
	match?: { index: number; snippet: string };
	pdfMatch?: { page: number; snippet: string };
	/** Anyone with the file's link can open it right now. */
	publicLink?: boolean;
	/** A current share link gives someone else access to the file. */
	shared?: boolean;
	creatorName?: string;
	archivedAt?: string;
	archivedByName?: string;
}

export interface ListWorkspaceOutputLibraryOptions {
	workspaceId?: string;
	kind?: WorkspaceOutputIndexRow["outputKind"];
	status?: WorkspaceOutputIndexRow["status"];
	maker?: OsOutputMakerFilter;
	createdFrom?: string;
	createdBefore?: string;
	includeCreatorName?: boolean;
	includeArchive?: boolean;
	/** Every word occurs in the title or searchable body, in any order. */
	search?: string;
	recoverSearch?: boolean;
	before?: {
		archivedAt?: string;
		updatedAt: string;
		outputId: string;
		searchExact?: boolean;
	};
	/** Exactly this title, ignoring spaces around either one. */
	title?: string;
	limit?: number;
	offset?: number;
}

/** What `String.trim` removes; Postgres `btrim` alone removes only spaces. */
const TRIMMED_CHARACTERS =
	"\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

// Version 0 stored the saved cell values without evaluating formulas.
const SHEET_CELL_INDEX_VERSION = 1;

type LibraryAccess = { organizationId: string; viewer: OsWorkspaceViewer };

function libraryConditions(
	db: DbQueryClient,
	params: LibraryAccess,
	options: Pick<
		ListWorkspaceOutputLibraryOptions,
		"workspaceId" | "kind" | "status"
	>,
) {
	const inArchivedWorkspace = exists(
		db
			.select({ id: osWorkspaces.id })
			.from(osWorkspaces)
			.where(
				and(
					eq(osWorkspaces.organizationId, params.organizationId),
					eq(osWorkspaces.id, workspaceOutputIndex.workspaceId),
					eq(osWorkspaces.status, "archived"),
				),
			),
	);
	return [
		eq(workspaceOutputIndex.organizationId, params.organizationId),
		eq(workspaceOutputIndex.isCurrent, 1),
		// Match the workspace list before search pagination. A null join is a
		// regular output, not evidence that a file was removed.
		sql`(${uploadedFile.status} is null or ${uploadedFile.status} <> 'removed'
			or ${uploadedFile.workspaceId} <> ${workspaceOutputIndex.workspaceId})`,
		osWorkspaceChildVisibleToPredicate(
			db,
			params.organizationId,
			workspaceOutputIndex.workspaceId,
			params.viewer,
		),
		options.workspaceId
			? eq(workspaceOutputIndex.workspaceId, options.workspaceId)
			: undefined,
		options.kind
			? eq(workspaceOutputIndex.outputKind, options.kind)
			: undefined,
		options.status === "active" && !options.workspaceId
			? and(
					eq(workspaceOutputIndex.status, "active"),
					sql`not ${inArchivedWorkspace}`,
				)
			: options.status === "archived" && !options.workspaceId
				? or(eq(workspaceOutputIndex.status, "archived"), inArchivedWorkspace)
				: options.status
					? eq(workspaceOutputIndex.status, options.status)
					: undefined,
	];
}

const libraryUploadJoin = (organizationId: string) =>
	and(
		eq(uploadedFile.id, workspaceOutputIndex.outputId),
		eq(uploadedFile.organizationId, organizationId),
		eq(uploadedFile.providerId, "tedix"),
		eq(uploadedFile.resourceType, "file"),
	);

function libraryCreatorName(
	db: DbQueryClient,
	{ organizationId, viewer }: LibraryAccess,
	kind: SQLWrapper,
	id: SQLWrapper,
	showUnnamedMember = true,
) {
	const safeName = (name: SQLWrapper) =>
		sql`nullif(btrim(case when strpos(${name}, '@') = 0 then ${name} end, ${TRIMMED_CHARACTERS}), '')`;
	const memberName = (memberKind: "human" | "browser_agent") =>
		db
			.select({
				name:
					memberKind === "human"
						? sql`coalesce(
							${safeName(organizationMembers.name)},
							${safeName(users.name)},
							${showUnnamedMember ? "Teammate" : null}
						)`.as("member_label")
						: organizationMembers.name,
			})
			.from(organizationMembers)
			.leftJoin(users, eq(users.id, organizationMembers.userId))
			.where(
				and(
					eq(organizationMembers.organizationId, organizationId),
					eq(organizationMembers.status, "active"),
					eq(organizationMembers.kind, memberKind),
					memberKind === "human"
						? isMember(organizationMembers.userId, id)
						: sql`${organizationMembers.userId} = ${id}`,
				),
			)
			.orderBy(organizationMembers.id)
			.limit(1);
	const tediName = db
		.select({
			name: sql`coalesce(nullif(btrim(${tedis.displayName}), ''), ${tedis.name})`,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, organizationId),
				sql`${tedis.id} = ${id}`,
				or(
					eq(tedis.scope, "organization"),
					anyIds(tedis.ownerUserId, viewer.userIds),
				),
			),
		);
	const agentName = db
		.select({ name: externalAgentPrincipals.displayName })
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, organizationId),
				sql`${externalAgentPrincipals.id} = ${id}`,
			),
		);
	return sql<string | null>`nullif(btrim(case ${kind}
		when 'user' then (${memberName("human")})
		when 'tedi' then (${tediName})
		when 'external_agent' then coalesce((${agentName}), (${memberName("browser_agent")}))
	end), '')`;
}

/** Distinct makers of visible files, including those outside the list page. */
export async function listWorkspaceOutputMakers(
	db: DbQueryClient,
	params: LibraryAccess,
	options: Pick<
		ListWorkspaceOutputLibraryOptions,
		"workspaceId" | "kind" | "status"
	>,
) {
	const makers = db
		.selectDistinct({
			kind: workspaceOutputIndex.outputCreatedByKind,
			id: workspaceOutputIndex.outputCreatedById,
		})
		.from(workspaceOutputIndex)
		.leftJoin(uploadedFile, libraryUploadJoin(params.organizationId))
		.where(
			and(
				...libraryConditions(db, params, options),
				inArray(workspaceOutputIndex.outputCreatedByKind, [
					"user",
					"tedi",
					"external_agent",
				]),
			),
		)
		.as("output_makers");
	const rows = await db
		.select({
			kind: makers.kind,
			id: makers.id,
			name: libraryCreatorName(db, params, makers.kind, makers.id).as(
				"maker_name",
			),
		})
		.from(makers);
	return rows.flatMap(({ kind, id, name }) =>
		kind !== "service" && name ? [{ kind, id, name }] : [],
	);
}

/**
 * Current-revision rows for the output library and search, newest archive
 * first in the Archived view and newest change first otherwise. Org-wide active
 * and archived views follow the workspace lifecycle; workspace-scoped reads
 * keep listing their outputs by output status.
 */
export async function listWorkspaceOutputLibrary(
	db: DbQueryClient,
	params: LibraryAccess,
	options: ListWorkspaceOutputLibraryOptions = {},
): Promise<WorkspaceOutputLibraryRow[]> {
	const conditions = libraryConditions(db, params, options);
	const includeArchive = options.includeArchive && options.status !== "active";
	const action = sql`${workspaceFeedLedger.summary}::jsonb -> 'action'`;
	const lifecycle = sql<string>`(${action} ->> 'operation')`;
	const lastLifecycle = db
		.select({
			operation: lifecycle.as("operation"),
			at: workspaceActivity.occurredAt,
			actorKind: workspaceActivity.actorKind,
			actorId: workspaceActivity.actorId,
		})
		.from(workspaceActivity)
		.innerJoin(
			workspaceFeedLedger,
			eq(workspaceFeedLedger.id, workspaceActivity.id),
		)
		.where(
			and(
				eq(workspaceActivity.organizationId, params.organizationId),
				eq(workspaceActivity.entityId, workspaceOutputIndex.outputId),
				eq(workspaceActivity.kind, "run"),
				eq(workspaceOutputIndex.status, "archived"),
				sql`${action} ->> 'resource' = 'outputs'`,
				sql`${action} ->> 'outcome' = 'applied'`,
				sql`${action} ->> 'surface' in ('output_metadata', 'workspace_object')`,
				inArray(lifecycle, ["archive", "restore"]),
			),
		)
		.orderBy(desc(workspaceActivity.occurredAt), desc(workspaceActivity.seq))
		.limit(1);
	const isArchive = sql`last_output_lifecycle.operation = 'archive'`;
	const archivedAt = includeArchive
		? sql<
				string | null
			>`case when ${isArchive} then last_output_lifecycle.occurred_at end`
		: sql<null>`null`;
	const archivedByName = includeArchive
		? sql<string | null>`case when ${isArchive} then ${libraryCreatorName(
				db,
				params,
				sql`last_output_lifecycle.actor_kind`,
				sql`last_output_lifecycle.actor_id`,
				false,
			)} end`
		: sql<null>`null`;
	const orderByArchive = includeArchive && options.status === "archived";
	const archiveSortAt = sql`coalesce(${archivedAt}, '')`;
	const order: SQL[] = [
		desc(workspaceOutputIndex.updatedAt),
		desc(workspaceOutputIndex.outputId),
	];
	if (orderByArchive) order.unshift(desc(archiveSortAt));
	const creatorName =
		options.includeCreatorName || options.maker
			? libraryCreatorName(
					db,
					params,
					workspaceOutputIndex.outputCreatedByKind,
					workspaceOutputIndex.outputCreatedById,
				)
			: sql<null>`null`;
	if (options.maker) {
		const { kind, id } = options.maker;
		conditions.push(
			eq(workspaceOutputIndex.outputCreatedByKind, kind),
			kind === "user"
				? isMember(sql`${id}`, workspaceOutputIndex.outputCreatedById)
				: eq(workspaceOutputIndex.outputCreatedById, id),
			sql`${creatorName} is not null`,
		);
	}
	if (options.createdFrom)
		conditions.push(
			gte(workspaceOutputIndex.outputCreatedAt, options.createdFrom),
		);
	if (options.createdBefore)
		conditions.push(
			lt(workspaceOutputIndex.outputCreatedAt, options.createdBefore),
		);
	// A name saved from a Mac can hold "ü" as two characters. It is compared in
	// one form here and stays stored as it was.
	const fileTitle = sql`normalize(${workspaceOutputIndex.title}, NFC)`;
	if (options.title !== undefined)
		conditions.push(
			sql`btrim(${fileTitle}, ${TRIMMED_CHARACTERS}) = ${options.title.trim().normalize("NFC")}`,
		);
	const words = searchWords(options.search ?? "");
	const contextWord = words.reduce(
		(longest, word) => (word.length > longest.length ? word : longest),
		"",
	);
	const passage = sql`search_passage.text`;
	const uploadInWorkspace = sql`${uploadedFile.workspaceId} = ${workspaceOutputIndex.workspaceId}`;
	if (
		options.search !== undefined ||
		options.createdFrom ||
		options.createdBefore
	) {
		conditions.push(
			or(
				isNull(uploadedFile.id),
				and(
					eq(uploadedFile.status, "active"),
					osWorkspaceChildVisibleToPredicate(
						db,
						params.organizationId,
						uploadedFile.workspaceId,
						params.viewer,
					),
				),
			),
		);
	}
	// A moved preview can still point at bytes in the original workspace.
	const body = sql`case when ${uploadedFile.id} is null or (${uploadInWorkspace} and ${uploadedFile.status} = 'active')
		then coalesce(nullif(${workspaceOutputIndex.bodySearchText}, ''), ${workspaceOutputIndex.searchText}) else '' end`;
	const search = options.search;
	const recoveryPattern =
		options.recoverSearch && search
			? searchRecoveryPattern(searchRecovery(search))
			: undefined;
	const recover = Boolean(recoveryPattern);
	const literal = (text: SQLWrapper) =>
		and(...containsWords(text, search ?? ""))!;
	const matches = (text: SQLWrapper) =>
		recoveryPattern
			? or(literal(text), sql`${text} ~* ${recoveryPattern}`)!
			: literal(text);
	// The ordinary word filter can find both parts inside a single compound.
	// Rank the typed spacing above that variant.
	const exactMatch = (text: SQLWrapper) =>
		recoveryPattern && words.length > 1
			? sql`(${literal(text)} and (strpos(${text}, ${words.join(" ")}) > 0 or ${text} !~* ${recoveryPattern}))`
			: literal(text);
	// PDF extraction keeps "## Page N" headings in the saved revision's text.
	// Only cite a page when all the words occur in its body.
	const pdfMatch = contextWord
		? sql<
				WorkspaceOutputLibraryRow["pdfMatch"] | null
			>`case when ${uploadInWorkspace} and ${uploadedFile.status} = 'active' then (
			select jsonb_build_object('page', page_number::int,
				'snippet', substr(page_text, greatest(1, strpos(lower(page_text), ${contextWord}) - 72), 280))
			from string_to_table(chr(10) || ${workspaceOutputIndex.bodySearchText}, chr(10) || '## Page ')
				with ordinality as sections(section, position)
			cross join lateral (select split_part(section, chr(10), 1) as page_number,
				btrim(replace(substr(section, strpos(section, chr(10)) + 1), chr(10), ' ')) as page_text) as pdf
			where position > 1 and page_number ~ '^[1-9][0-9]{0,4}$' and strpos(section, chr(10)) > 0
				and ${and(...containsWords(sql`lower(page_text)`, words.join(" ")))}
			order by position limit 1
		) end`
		: sql<null>`null`;
	const currentCellIndex = eq(
		workspaceOutputIndex.sheetCellIndexVersion,
		SHEET_CELL_INDEX_VERSION,
	);
	const needsCellIndex = sql<boolean>`${workspaceOutputIndex.outputKind} = 'sheet' and not ${currentCellIndex}`;
	const cellText = sql`(value->>0)`;
	const cell = search
		? sql<string | null>`(case when ${currentCellIndex} then (
			select concat_ws(':', (${exactMatch(cellText)})::int, value->>1, value->>2, value->>3)
			from jsonb_array_elements(${workspaceOutputIndex.sheetCells}) as cells(value)
			where ${matches(cellText)}
			${recover ? sql`order by ${exactMatch(cellText)} desc` : sql``}
			limit 1
		) end)`
		: sql<null>`null`;
	const renameSummary = sql`${workspaceFeedLedger.summary}::jsonb`;
	const formerName = sql`lower(normalize(candidate.title, NFC))`;
	// Only use titles from successful renames in the file's current workspace.
	// Older records only carry the title that was set, not the one it replaced.
	const formerTitleMatch =
		search && words.length > 0
			? sql`lateral (
			select candidate.title, ${exactMatch(formerName)} as is_exact
			from ${workspaceActivity}
			join ${workspaceFeedLedger} on ${workspaceFeedLedger.id} = ${workspaceActivity.id}
			cross join lateral (values (${renameSummary} ->> 'previousTitle'), (${renameSummary} ->> 'title')) as candidate(title)
			where ${workspaceOutputIndex.outputKind} = 'sheet'
				and ${workspaceActivity.organizationId} = ${params.organizationId}
				and ${workspaceActivity.workspaceId} = ${workspaceOutputIndex.workspaceId}
				and ${workspaceActivity.entityId} = ${workspaceOutputIndex.outputId}
				and ${workspaceActivity.kind} = 'run'
				and ${renameSummary} -> 'action' @> '{"resource":"outputs","operation":"rename","outcome":"applied","surface":"output_metadata"}'::jsonb
				and ${formerName} <> lower(${fileTitle})
				and ${matches(formerName)}
			order by is_exact desc, ${workspaceActivity.seq} desc, candidate.title
			limit 1
		) as former_title_match`
			: undefined;
	let formerTitle = sql<string | null>`null`;
	let exact = sql<boolean>`false`;
	if (search) {
		const text = sql`(lower(${fileTitle} || ' ' || case when ${workspaceOutputIndex.outputKind} = 'sheet' then '' else replace(${body}, chr(10), ' ') end))`;
		const currentMatch = or(matches(text), sql`${cell} is not null`)!;
		if (formerTitleMatch)
			formerTitle = sql<
				string | null
			>`case when not (${currentMatch}) then former_title_match.title end`;
		conditions.push(
			or(currentMatch, sql`${formerTitle} is not null`, needsCellIndex)!,
		);
		if (recover) {
			exact = sql<boolean>`(${exactMatch(text)} or coalesce(left(${cell}, 1) = '1', false)
				${formerTitleMatch ? sql`or (${formerTitle} is not null and former_title_match.is_exact)` : sql``})`;
			order.unshift(desc(exact));
		}
	}
	if (options.before) {
		const {
			archivedAt: beforeArchive,
			updatedAt,
			outputId,
			searchExact,
		} = options.before;
		conditions.push(sql`(
			${recover && searchExact !== undefined ? sql`${exact}, ` : sql``}
			${orderByArchive ? sql`${archiveSortAt}, ` : sql``}
			${workspaceOutputIndex.updatedAt}, ${workspaceOutputIndex.outputId}
		) < (
			${recover && searchExact !== undefined ? sql`${searchExact}::boolean, ` : sql``}
			${orderByArchive ? sql`${beforeArchive ?? ""}, ` : sql``}
			${updatedAt}, ${outputId}
		)`);
	}
	const {
		bodySearchText: _,
		sheetCells: _cells,
		sheetCellIndexVersion: _cellVersion,
		...metadata
	} = prefixedColumns(workspaceOutputIndex, "index");
	const query = db
		.select({
			index: metadata,
			pdfMatch: pdfMatch.as("pdf_page_match"),
			creatorName: creatorName.as("output_creator_name"),
			archivedAt: archivedAt.as("output_archived_at"),
			archivedByName: archivedByName.as("output_archived_by_name"),
			match: (contextWord
				? sql<WorkspaceOutputLibraryRow["match"] | null>`(
					select jsonb_build_object(
						'index', search_passage.ordinality - 1,
						'snippet', substr(${passage}, greatest(1,
							${
								recoveryPattern
									? sql`coalesce(nullif(strpos(lower(${passage}), ${contextWord}), 0),
									regexp_instr(${passage}, ${recoveryPattern}, 1, 1, 0, 'i'))`
									: sql`strpos(lower(${passage}), ${contextWord})`
							} - 72), 280)
					)
					from string_to_table(${workspaceOutputIndex.bodySearchText}, chr(10))
						with ordinality as search_passage(text, ordinality)
					where ${uploadedFile.id} is null
						and ${matches(sql`lower(${passage})`)}
					order by ${recover ? sql`${exactMatch(sql`lower(${passage})`)} desc, ` : sql``} search_passage.ordinality
					limit 1
				)`
				: sql<null>`null`
			).as("search_passage_match"),
			publicLink: sql<boolean>`${exists(
				db
					.select({ id: osShareLinks.id })
					.from(osShareLinks)
					.where(
						and(
							eq(osShareLinks.organizationId, params.organizationId),
							eq(osShareLinks.resourceId, workspaceOutputIndex.outputId),
							eq(osShareLinks.resourceType, "output"),
							eq(osShareLinks.access, "anyone_with_link"),
							isNull(osShareLinks.revokedAt),
							isNull(osShareLinks.disabledAt),
							or(
								isNull(osShareLinks.expiresAt),
								gt(osShareLinks.expiresAt, new Date().toISOString()),
							),
							sql`(${osWorkspaces.visibility} is distinct from 'private' or ${osShareLinks.standalone} is true)`,
						),
					),
			)}`.as("has_public_link"),
			shared: sql<boolean>`${exists(
				db
					.select({ id: osShareLinks.id })
					.from(osShareLinks)
					.where(
						and(
							eq(osShareLinks.organizationId, params.organizationId),
							eq(osShareLinks.resourceId, workspaceOutputIndex.outputId),
							eq(osShareLinks.resourceType, "output"),
							isNull(osShareLinks.revokedAt),
							isNull(osShareLinks.disabledAt),
							or(
								isNull(osShareLinks.expiresAt),
								gt(osShareLinks.expiresAt, new Date().toISOString()),
							),
							or(
								eq(osShareLinks.access, "anyone_with_link"),
								eq(osShareLinks.access, "organization"),
								and(
									eq(osShareLinks.access, "invited"),
									exists(
										db
											.select({ id: osShareLinkInvitees.id })
											.from(osShareLinkInvitees)
											.where(
												and(
													eq(
														osShareLinkInvitees.organizationId,
														params.organizationId,
													),
													eq(osShareLinkInvitees.shareLinkId, osShareLinks.id),
												),
											),
									),
								),
							),
							sql`(${osWorkspaces.visibility} is distinct from 'private' or ${osShareLinks.standalone} is true)`,
						),
					),
			)}`.as("has_active_share"),
			location: sql<string | null>`substr(${cell}, 3)`.as("cell_location"),
			formerTitle: formerTitle.as("former_title"),
			searchExact: exact.as("search_exact"),
			needsCellIndex: needsCellIndex.as("needs_cell_index"),
			fileName: sql<
				string | null
			>`case when ${uploadInWorkspace} then ${uploadedFile.name} end`.as(
				"uploaded_file_name",
			),
			fileMetadata: sql<
				string | null
			>`case when ${uploadInWorkspace} then ${uploadedFile.metadata} end`.as(
				"uploaded_file_metadata",
			),
			workspaceId: sql<string | null>`${osWorkspaces.id}`.as("ws_id"),
			workspaceName: sql<string | null>`${osWorkspaces.name}`.as("ws_name"),
			workspaceStatus: sql<string | null>`${osWorkspaces.status}`.as(
				"ws_status",
			),
		})
		.from(workspaceOutputIndex)
		.leftJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.id, workspaceOutputIndex.workspaceId),
				eq(osWorkspaces.organizationId, params.organizationId),
			),
		)
		.leftJoin(uploadedFile, libraryUploadJoin(params.organizationId))
		.$dynamic();
	if (includeArchive)
		query.leftJoin(
			sql`lateral (${lastLifecycle}) as last_output_lifecycle`,
			sql`true`,
		);
	if (formerTitleMatch) query.leftJoin(formerTitleMatch, sql`true`);
	const rows = await query
		.where(and(...conditions))
		.orderBy(...order)
		.limit(Math.min(Math.max(options.limit ?? 100, 1), 500))
		.offset(options.offset ?? 0);
	return rows.map((row) => ({
		index: row.index as WorkspaceOutputLibraryRow["index"],
		...(row.creatorName ? { creatorName: row.creatorName } : {}),
		...(row.archivedAt ? { archivedAt: row.archivedAt } : {}),
		...(row.archivedByName ? { archivedByName: row.archivedByName } : {}),
		...(row.match ? { match: row.match } : {}),
		...(row.pdfMatch ? { pdfMatch: row.pdfMatch } : {}),
		publicLink: row.publicLink,
		shared: row.shared,
		cellLocation: row.location ?? undefined,
		...(row.formerTitle ? { formerTitle: row.formerTitle } : {}),
		...(recover ? { searchExact: row.searchExact } : {}),
		needsCellIndex: row.needsCellIndex,
		uploadedFile:
			row.fileName && row.fileMetadata
				? { name: row.fileName, metadata: row.fileMetadata }
				: null,
		workspace:
			row.workspaceId && row.workspaceName && row.workspaceStatus
				? {
						id: row.workspaceId,
						name: osWorkspaceDisplayName(row.workspaceName),
						status: row.workspaceStatus,
					}
				: null,
	}));
}

export async function indexSheetCells(
	db: DbQueryClient,
	organizationId: string,
	revisionId: string,
	cells: NonNullable<WorkspaceOutputIndexRow["sheetCells"]>,
) {
	await db
		.update(workspaceOutputIndex)
		.set({
			sheetCells: cells,
			sheetCellIndexVersion: SHEET_CELL_INDEX_VERSION,
		})
		.where(
			and(
				eq(workspaceOutputIndex.organizationId, organizationId),
				eq(workspaceOutputIndex.revisionId, revisionId),
				eq(workspaceOutputIndex.isCurrent, 1),
				eq(workspaceOutputIndex.outputKind, "sheet"),
				sql`${workspaceOutputIndex.sheetCellIndexVersion} < ${SHEET_CELL_INDEX_VERSION}`,
			),
		);
}

export async function retireWorkspaceOutputIndex(
	db: DbQueryClient,
	params: { organizationId: string; outputId: string },
): Promise<void> {
	await db.batch([
		lockWorkspaceOutputProjection(db, params.organizationId, [params.outputId]),
		db.insert(workspaceOutputDeletions).values(params).onConflictDoNothing(),
		deleteOutputCommentsStatement(db, params),
		db
			.update(workspaceOutputIndex)
			.set({ isCurrent: 0, bodySearchText: null })
			.where(
				and(
					eq(workspaceOutputIndex.organizationId, params.organizationId),
					eq(workspaceOutputIndex.outputId, params.outputId),
				),
			),
	]);
}

/**
 * The recorded change summary behind each activity row, by row id. No event
 * body leaves the query owner. A row whose record does not match it exactly
 * has no entry.
 */
export async function listWorkspaceActivitySources(
	db: DbQueryClient,
	organizationId: string,
	rows: readonly Pick<
		WorkspaceActivityRow,
		"id" | "workspaceId" | "seq" | "changeRecordId"
	>[],
): Promise<Map<string, string>> {
	if (!rows.length) return new Map();
	const records = await db
		.select({
			id: workspaceFeedLedger.id,
			workspaceId: workspaceFeedLedger.workspaceId,
			seq: workspaceFeedLedger.seq,
			changeRecordId: workspaceFeedLedger.changeRecordId,
			summary: workspaceFeedLedger.summary,
		})
		.from(workspaceFeedLedger)
		.where(
			and(
				eq(workspaceFeedLedger.organizationId, organizationId),
				sql`${workspaceFeedLedger.id} = ANY(${pgTextArray(rows.map((row) => row.id))}::text[])`,
			),
		);
	const byId = new Map(records.map((record) => [record.id, record]));
	return new Map(
		rows.flatMap((row): [string, string][] => {
			const record = byId.get(row.id);
			return record?.workspaceId === row.workspaceId &&
				record.seq === row.seq &&
				record.changeRecordId === row.changeRecordId
				? [[row.id, record.summary]]
				: [];
		}),
	);
}
