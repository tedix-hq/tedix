import { pgTextArray } from "../../core-store/pg-sql";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
/**
 * Canonical accountable PARTY for separation-of-duties comparisons.
 *
 * A principal reference (`type:id`) is not a party. An `external_agent`
 * principal bound `owner_user` is a plugin host acting on its human owner's
 * OAuth session, so it and that owner are ONE party: the owner cannot approve,
 * decide, corroborate, or review what their own owner-host agent requested or
 * executed. Every independence check compares canonical parties, never raw
 * principal references. Suspended/retired principals keep their party: status
 * never makes an owner independent of their own agent.
 */

import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

export interface WorkPartyRef {
	type: string;
	id: string;
}

function workPartyKey(party: WorkPartyRef): string {
	return `${party.type}:${party.id}`;
}

/** Party keys resolve through this map; unknown refs are their own party. */
export type CanonicalPartyMap = ReadonlyMap<string, string>;

export function canonicalPartyKey(
	map: CanonicalPartyMap,
	party: WorkPartyRef,
): string {
	const key = workPartyKey(party);
	return map.get(key) ?? key;
}

export function isSameCanonicalParty(
	map: CanonicalPartyMap,
	left: WorkPartyRef,
	right: WorkPartyRef,
): boolean {
	return canonicalPartyKey(map, left) === canonicalPartyKey(map, right);
}

const MAX_RESOLVED_EXTERNAL_PRINCIPALS = 50;

/** The human party represented by a principal, independent of its current status. */
export function canonicalWorkPartyOwner() {
	return sql<string | null>`CASE
				WHEN ${externalAgentPrincipals.credentialBindingType} = 'owner_user' THEN ${externalAgentPrincipals.credentialBindingId}
				WHEN ${externalAgentPrincipals.credentialBindingType} = 'api_key'
					AND jsonb_typeof(${externalAgentPrincipals.metadata} -> 'representedUserId') = 'string'
					AND length(trim(${externalAgentPrincipals.metadata} ->> 'representedUserId')) > 0
				THEN ${externalAgentPrincipals.metadata} ->> 'representedUserId'
				ELSE NULL END`;
}

/**
 * One bounded statement maps owner-host and represented API-key principals to
 * their canonical human party. Other refs map to themselves.
 */
export async function resolveCanonicalWorkParties(
	db: DbQueryClient,
	params: { organizationId: string; parties: readonly WorkPartyRef[] },
): Promise<CanonicalPartyMap> {
	const principalIds = [
		...new Set(
			params.parties
				.filter((party) => party.type === "external_agent")
				.map((party) => party.id),
		),
	];
	const map = new Map<string, string>();
	if (principalIds.length === 0) return map;
	if (principalIds.length > MAX_RESOLVED_EXTERNAL_PRINCIPALS)
		throw new Error(
			`Canonical party resolution is capped at ${MAX_RESOLVED_EXTERNAL_PRINCIPALS} external-agent principals`,
		);
	const rows = await db
		.select({
			principalId: externalAgentPrincipals.id,
			ownerUserId: canonicalWorkPartyOwner(),
		})
		.from(externalAgentPrincipals)
		.where(
			and(
				eq(externalAgentPrincipals.organizationId, params.organizationId),
				// bound-params: capped to 50 distinct principal ids above.
				sql`${externalAgentPrincipals.id} = ANY(${pgTextArray(principalIds)}::text[])`,
			),
		);
	for (const row of rows) {
		if (!row.ownerUserId) continue;
		map.set(
			workPartyKey({ type: "external_agent", id: row.principalId }),
			workPartyKey({ type: "user", id: row.ownerUserId }),
		);
	}
	return map;
}

/** Convenience for a single pairwise independence check. */
export async function areSameWorkParty(
	db: DbQueryClient,
	params: { organizationId: string; left: WorkPartyRef; right: WorkPartyRef },
): Promise<boolean> {
	const map = await resolveCanonicalWorkParties(db, {
		organizationId: params.organizationId,
		parties: [params.left, params.right],
	});
	return isSameCanonicalParty(map, params.left, params.right);
}
