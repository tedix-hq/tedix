import {
	and,
	asc,
	desc,
	eq,
	exists,
	isNotNull,
	isNull,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import type { Tedi } from "../schema/tedis";
import { type TediStatus } from "../schema/tedi-status";
import { anyIds } from "../core-store/pg-sql";
import { tediRoleAssignments, tedis } from "../schema-pg/tables/tedis";

/**
 * List an organization's live tedis.
 *
 * Retired tedis are excluded by default. Retirement is a soft delete — the row
 * (and every tediId-scoped cognitive table hanging off it) stays stored — so
 * every caller that means "the workers this org currently operates" must not
 * see them. Pass `includeRetired` only for recovery/audit reads that
 * deliberately want the retired estate.
 */
export async function getTedisByOrganization(
	db: DbClient,
	organizationId: string,
	options?: { includeRetired?: boolean },
): Promise<Tedi[]> {
	return db
		.select()
		.from(tedis)
		.where(
			options?.includeRetired
				? eq(tedis.organizationId, organizationId)
				: and(
						eq(tedis.organizationId, organizationId),
						isNull(tedis.retiredAt),
					),
		);
}

/** Complete tenant-scoped roster search with a bounded page and matching total. */
function rosterOrder(options: {
	includeRetired?: boolean;
	sort?: "name" | "status" | "lastActivity";
	order?: "asc" | "desc";
}): SQL[] {
	if (options.includeRetired) return [desc(tedis.retiredAt)];
	if (!options.sort) return [asc(tedis.slug)];
	const direction = options.order === "desc" ? sql`desc` : sql`asc`;
	// Rows without a value sort last in both directions.
	const column =
		options.sort === "name"
			? sql`lower(coalesce(${tedis.displayName}, ${tedis.name}))`
			: options.sort === "status"
				? sql`${tedis.status}`
				: sql`coalesce(${tedis.lastActivityAt}, ${tedis.lastSeenAt})`;
	return [
		sql`case when ${column} is null then 1 else 0 end`,
		sql`${column} ${direction}`,
		asc(tedis.slug),
	];
}

export async function listTediRoster(
	db: DbClient,
	options: {
		organizationId: string;
		limit: number;
		offset: number;
		search?: string;
		status?: TediStatus | "unknown";
		includeRetired?: boolean;
		sort?: "name" | "status" | "lastActivity";
		order?: "asc" | "desc";
	},
): Promise<{ data: Tedi[]; total: number }> {
	const contains = (column: SQLWrapper, term: string) =>
		sql`strpos(lower(${column}), lower(${term})) > 0`;
	const conditions: SQL[] = [
		eq(tedis.organizationId, options.organizationId),
		options.includeRetired
			? isNotNull(tedis.retiredAt)
			: isNull(tedis.retiredAt),
	];
	if (options.status) {
		conditions.push(
			options.status === "unknown"
				? isNull(tedis.status)
				: eq(tedis.status, options.status),
		);
	}
	// Each term adds multiple parameters to both queries.
	const searchTerms = options.search?.trim().split(/\s+/).filter(Boolean) ?? [];
	for (const term of searchTerms.slice(0, 6)) {
		const matchingRole = db
			.select({ id: tediRoleAssignments.id })
			.from(tediRoleAssignments)
			.where(
				and(
					eq(tediRoleAssignments.organizationId, options.organizationId),
					eq(tediRoleAssignments.tediId, tedis.id),
					eq(tediRoleAssignments.status, "active"),
					or(
						contains(tediRoleAssignments.roleName, term),
						contains(tediRoleAssignments.careerStage, term),
					),
				),
			);
		conditions.push(
			or(
				contains(tedis.displayName, term),
				contains(tedis.name, term),
				contains(tedis.slug, term),
				contains(tedis.personality, term),
				exists(matchingRole),
			)!,
		);
	}
	const where = and(...conditions);
	const data = await db
		.select()
		.from(tedis)
		.where(where)
		.orderBy(...rosterOrder(options), asc(tedis.id))
		.limit(options.limit)
		.offset(options.offset);
	const total = await db.$count(tedis, where);
	return { data, total };
}

export function buildTediDisplayNamesByIdsStatement(
	db: DbQueryClient,
	input: {
		organizationId: string;
		ids: readonly string[];
		visibleToUserId?: string;
	},
) {
	return db
		.select({
			id: tedis.id,
			name: tedis.name,
			displayName: tedis.displayName,
			slug: tedis.slug,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, input.organizationId),
				anyIds(tedis.id, input.ids),
				input.visibleToUserId === undefined
					? undefined
					: or(
							eq(tedis.scope, "organization"),
							eq(tedis.ownerUserId, input.visibleToUserId),
						),
			),
		);
}

/** Bounded identity/display projection for an org-scoped set of tedis. */
export async function listTediDisplayNamesByIds(
	db: DbQueryClient,
	input: Parameters<typeof buildTediDisplayNamesByIdsStatement>[1],
): Promise<Array<Pick<Tedi, "id" | "name" | "displayName" | "slug">>> {
	const ids = [...new Set(input.ids)];
	if (ids.length === 0) return [];
	return buildTediDisplayNamesByIdsStatement(db, {
		...input,
		ids,
	});
}

/** The owner of each tedi that has one, retired tedis included. */
export async function getTediOwnersByIds(
	db: DbQueryClient,
	organizationId: string,
	ids: readonly string[],
): Promise<Map<string, string>> {
	if (!ids.length) return new Map();
	const rows = await db
		.select({ id: tedis.id, ownerUserId: tedis.ownerUserId })
		.from(tedis)
		.where(
			and(eq(tedis.organizationId, organizationId), anyIds(tedis.id, ids)),
		);
	return new Map(
		rows.flatMap((row) => (row.ownerUserId ? [[row.id, row.ownerUserId]] : [])),
	);
}
