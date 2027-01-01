/** Aggregate gateway membership writes on app metadata. */

import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { apps } from "../schema-pg/tables/access";
import { aggregateAppEntryMatchesSql } from "./aggregate-app-links";

export function aggregateArrayRead(
	key: "aggregateApps" | "inactiveAggregateApps" | "aggregateTedis",
) {
	return sql`coalesce(nullif(${apps.metadata} -> 'mcpConfig' -> ${key}::text, 'null'::jsonb), '[]'::jsonb)`;
}

export function aggregateArrayRows(array: SQL) {
	return sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${array}) = 'array' THEN ${array} ELSE '[]'::jsonb END) WITH ORDINALITY AS aggregate_entry(value, position)`;
}

export function aggregateArrayCollect(
	array: SQL,
	where: SQL,
	value = sql`value`,
) {
	return sql`(select coalesce(jsonb_agg(${value} ORDER BY position), '[]'::jsonb) from ${aggregateArrayRows(array)} where ${where})`;
}

export function sharedGatewayPredicate(
	organizationId: string,
	gatewayId: string,
) {
	return and(
		eq(apps.id, gatewayId),
		eq(apps.organizationId, organizationId),
		sql`${apps.metadata} -> 'mcpConfig' @> '{"authMode":"authenticated","codeMode":true}'::jsonb`,
	);
}

/** Add a newly created tedi against the current row, retaining any existing surface. */
export function buildAddGatewayTediStatement(
	db: DbQueryClient,
	organizationId: string,
	gatewayId: string,
	slug: string,
) {
	const members = aggregateArrayRead("aggregateTedis");
	const entry = sql`jsonb_build_object('slug', ${slug}::text, 'surface', 'full')`;
	const next = sql`case
		when exists (select 1 from ${aggregateArrayRows(members)} where value ->> 'slug' = ${slug})
			then ${members}
		when jsonb_typeof(${members}) = 'array' then ${members} || jsonb_build_array(${entry})
		else jsonb_build_array(${entry})
	end`;
	return db
		.update(apps)
		.set({
			metadata: sql`jsonb_set(${apps.metadata}, '{mcpConfig,aggregateTedis}', ${next})`,
			updatedAt: new Date().toISOString(),
		})
		.where(sharedGatewayPredicate(organizationId, gatewayId));
}

/** Replace stale CMS links for the same slug while retaining a configured prefix and restrictions. */
export async function upsertCmsGatewayMember(
	db: DbQueryClient,
	organizationId: string,
	gatewayId: string,
	member: {
		appId: string;
		slug: string;
		prefix: string;
	},
) {
	const { appId, slug, prefix: preferredPrefix } = member;
	const members = aggregateArrayRead("aggregateApps");
	const matches = sql`coalesce(value ->> 'appId' = ${appId} OR value ->> 'slug' = ${slug}, false)`;
	const prefix = sql`nullif(value ->> 'prefix', '')`;
	const fresh = sql`${sql.param({ appId, slug, prefix: preferredPrefix }, apps.metadata)}::jsonb`;
	const routingPrefix = sql`coalesce(${prefix}, ${preferredPrefix})`;
	const stamped = sql`value || ${fresh} || jsonb_build_object('prefix', ${routingPrefix}::text)`;
	const updated = sql`(select ${stamped} from ${aggregateArrayRows(members)} where ${matches} order by (${prefix} is not null) desc, position limit 1)`;
	const nextMember = sql`coalesce(${updated}, ${fresh})`;
	const remaining = aggregateArrayCollect(members, sql`not ${matches}`);
	const next = sql`${remaining} || jsonb_build_array(${nextMember})`;
	const metadata = sql`jsonb_set(coalesce(${apps.metadata}, '{}'::jsonb), '{mcpConfig}', coalesce(nullif(${apps.metadata}->'mcpConfig', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('aggregateApps', ${next}))`;
	return db
		.update(apps)
		.set({ metadata, updatedAt: new Date().toISOString() })
		.where(and(eq(apps.id, gatewayId), eq(apps.organizationId, organizationId)))
		.returning({ id: apps.id });
}

/**
 * Atomically change only one gateway member; preserve all other metadata.
 *
 * Entries are matched by app id (slug for entries written before ids were
 * stored). Enabling stamps the member's current `{ appId, slug }` onto its
 * entry, so a renamed app stays linked and old slug-only entries gain an id.
 */
export async function setAppGatewayMembership(
	db: DbClient,
	organizationId: string,
	gatewayId: string,
	member: { appId: string; slug: string },
	enabled: boolean,
) {
	const { appId, slug } = member;
	const matches = aggregateAppEntryMatchesSql(member);
	const members = aggregateArrayRead("aggregateApps");
	const inactive = aggregateArrayRead("inactiveAggregateApps");
	const identity = sql`${sql.param({ appId, slug }, apps.metadata)}::jsonb`;
	const stamp = sql`value || ${identity}`;
	const activeMatches = aggregateArrayCollect(members, matches);
	const savedMatches = aggregateArrayCollect(inactive, matches, stamp);
	const stampedMembers = aggregateArrayCollect(
		members,
		sql`true`,
		sql`case when ${matches} then ${stamp} else value end`,
	);
	const filtered = aggregateArrayCollect(members, sql`not ${matches}`);
	const inactiveFiltered = aggregateArrayCollect(inactive, sql`not ${matches}`);
	const restored = sql`case when jsonb_array_length(${savedMatches}) > 0 then ${savedMatches} else jsonb_build_array(${identity}) end`;
	const next = enabled
		? sql`case when jsonb_array_length(${activeMatches}) > 0 then ${stampedMembers} else ${members} || ${restored} end`
		: filtered;
	const nextInactive = enabled
		? inactiveFiltered
		: sql`case when jsonb_array_length(${activeMatches}) = 0 then ${inactive} else ${inactiveFiltered} || ${activeMatches} end`;
	const metadata = sql`jsonb_set(coalesce(${apps.metadata}, '{}'::jsonb), '{mcpConfig}', coalesce(nullif(${apps.metadata}->'mcpConfig', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('aggregateApps', ${next}, 'inactiveAggregateApps', ${nextInactive}))`;
	return db
		.update(apps)
		.set({
			metadata,
			updatedAt: new Date().toISOString(),
		})
		.where(and(eq(apps.id, gatewayId), eq(apps.organizationId, organizationId)))
		.returning({ id: apps.id });
}
