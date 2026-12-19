import {
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { organizationMembers } from "../schema/organization-members";
import { type RuntimeState, type TediStatus } from "../schema/tedi-status";
import { type Tedi, tedis } from "../schema/tedis";
import { chunkForBoundParams } from "../utils/batch";

/**
 * Get the live tedi holding a globally-unique slug.
 *
 * Retirement renames the slug, so a retired worker cannot answer to its old
 * name; the `retiredAt` predicate also stops the renamed slug from routing.
 */
export async function getTediByGlobalSlug(
	db: DbClient,
	slug: string,
): Promise<Tedi | undefined> {
	return db.query.tedis.findFirst({
		where: { slug, retiredAt: { isNull: true } },
	});
}

/** Runtime-routing projection for a tedi, keyed by its globally-unique slug. */
export interface TediRuntimeMeta {
	slug: string;
	id: string;
	organizationId: string;
	runtimeKind: "agent";
	runtimeState: RuntimeState;
	status: TediStatus | null;
}

/**
 * Batched, cross-org runtime-metadata lookup by globally-unique slug.
 *
 * Backs the MCP aggregate edge's runtime-kind hydration: the edge only holds
 * slugs in app metadata, and `tedis` is the authoritative source of runtime
 * kind + credential identity. Slugs are globally unique (`uniq_tedi_slug`), so
 * this is deliberately NOT org-scoped — the caller is a service-binding-only
 * internal endpoint. Returns the same 6-field projection the edge consumes.
 */
export async function listTediRuntimeMetaBySlugs(
	db: DbClient,
	slugs: string[],
): Promise<TediRuntimeMeta[]> {
	const unique = Array.from(new Set(slugs));
	if (unique.length === 0) return [];
	const rows: TediRuntimeMeta[] = [];
	// D1 caps bound parameters at 100 per statement; chunk the slug IN() list.
	for (const chunk of chunkForBoundParams(unique, 50)) {
		rows.push(
			...(await db
				.select({
					slug: tedis.slug,
					id: tedis.id,
					organizationId: tedis.organizationId,
					runtimeKind: tedis.runtimeKind,
					runtimeState: tedis.runtimeState,
					status: tedis.status,
				})
				.from(tedis)
				.where(inArray(tedis.slug, chunk))),
		);
	}
	return rows;
}

/** A tedi one caller may reach directly as a gateway namespace. */
export interface CallableTediMeta {
	slug: string;
	id: string;
	organizationId: string;
	scope: "personal" | "organization";
	runtimeKind: Tedi["runtimeKind"];
}

/**
 * The active tedis of one organization, among `slugs`, that a caller may mount
 * as a direct gateway namespace.
 *
 * An organization tedi is returned for any caller of the organization. A
 * personal tedi is returned only when `callerUserId` resolves to an active
 * member of the organization whose canonical user id is the tedi's owner; the
 * caller id may be the canonical id or the sign-in subject, in the precedence
 * `createTedi` uses to store the owner. Without `callerUserId`, or for a
 * personal tedi with no owner, nothing personal is returned.
 *
 * Inactive follows the aggregate edge: archived, retired, or status
 * error/paused/provisioning. A null scope is never returned.
 */
export async function listCallableTedisBySlugs(
	db: DbClient,
	input: { organizationId: string; slugs: string[]; callerUserId?: string },
): Promise<CallableTediMeta[]> {
	// One statement: the slugs plus about ten other bound values stay under D1's 100.
	const slugs = Array.from(new Set(input.slugs)).slice(0, 40);
	if (slugs.length === 0) return [];
	const memberUserId = (subject: SQL) =>
		db
			.select({ memberUserId: organizationMembers.userId })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, input.organizationId),
					subject,
					isNotNull(organizationMembers.userId),
					sql`coalesce(${organizationMembers.status}, 'active') = 'active'`,
				),
			)
			.limit(1);
	const mountable = input.callerUserId
		? or(
				eq(tedis.scope, "organization"),
				and(
					eq(tedis.scope, "personal"),
					isNotNull(tedis.ownerUserId),
					sql`${tedis.ownerUserId} = coalesce((${memberUserId(
						eq(organizationMembers.userId, input.callerUserId),
					)}), (${memberUserId(
						eq(organizationMembers.descopeUserId, input.callerUserId),
					)}))`,
				),
			)
		: eq(tedis.scope, "organization");
	const rows = await db
		.select({
			slug: tedis.slug,
			id: tedis.id,
			organizationId: tedis.organizationId,
			scope: tedis.scope,
			runtimeKind: tedis.runtimeKind,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, input.organizationId),
				// bound-params: slugs is capped at 40 above
				inArray(tedis.slug, slugs),
				isNull(tedis.retiredAt),
				sql`${tedis.runtimeState} <> 'archived'`,
				sql`coalesce(${tedis.status}, 'active') not in ('error', 'paused', 'provisioning')`,
				mountable,
			),
		);
	return rows.flatMap((row) =>
		row.scope ? [{ ...row, scope: row.scope }] : [],
	);
}

/** Durable Object instance name for inbound Agent-runtime email routing. */
export async function getTediAgentIdBySlug(
	db: DbClient,
	slug: string,
): Promise<string | null> {
	const [row] = await db
		.select({
			agentId: sql<string>`coalesce(${tedis.isolateAgentId}, ${tedis.slug})`,
		})
		.from(tedis)
		.where(eq(tedis.slug, slug))
		.limit(1);
	return row?.agentId ?? null;
}

/**
 * Get active (non-paused) tedi slug by ID.
 * Used by outbound email to resolve the from-address slug.
 */
export async function getActiveTediSlugById(
	db: DbClient,
	tediId: string,
): Promise<string | undefined> {
	const result = await db
		.select({ slug: tedis.slug })
		.from(tedis)
		.where(
			and(
				eq(tedis.id, tediId),
				sql`${tedis.status} != 'paused'`,
				isNull(tedis.retiredAt),
			),
		)
		.limit(1);
	return result[0]?.slug;
}
