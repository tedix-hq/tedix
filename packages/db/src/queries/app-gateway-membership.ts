/** Aggregate gateway membership writes on app metadata. */

import { coreStore, jsonRead, jsonType } from "../core-store/dialect";
import type { SQL, SQLWrapper } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { and, eq, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { apps as schemaApps } from "../schema/apps";
import { aggregateAppEntryMatchesSql } from "./aggregate-app-links";

export function aggregateArrayRead(
	db: DbClient,
	metadata: SQLWrapper,
	path: readonly string[],
) {
	const value = jsonRead(db, metadata, path, "json");
	return coreStore(db) === "postgres"
		? sql`coalesce(nullif(${value}, 'null'::jsonb), '[]'::jsonb)`
		: sql`coalesce(${value}, json('[]'))`;
}

export function aggregateArrayRows(db: DbQueryClient, array: SQL) {
	return coreStore(db) === "postgres"
		? sql`jsonb_array_elements(CASE WHEN jsonb_typeof(${array}) = 'array' THEN ${array} ELSE '[]'::jsonb END) WITH ORDINALITY AS aggregate_entry(value, position)`
		: sql`json_each(${array}) AS aggregate_entry`;
}

export function aggregateArrayCollect(
	db: DbQueryClient,
	array: SQL,
	where: SQL,
	value?: SQL,
) {
	return coreStore(db) === "postgres"
		? sql`(select coalesce(jsonb_agg(${value ?? sql`value`} ORDER BY position), '[]'::jsonb) from ${aggregateArrayRows(db, array)} where ${where})`
		: sql`(select coalesce(json_group_array(${value ?? sql`json(value)`}), json('[]')) from ${aggregateArrayRows(db, array)} where ${where})`;
}

function aggregateArrayAppend(db: DbClient, left: SQL, right: SQL) {
	return coreStore(db) === "postgres"
		? sql`(${left} || ${right})`
		: sql`(select json_group_array(json(value)) from (select value from json_each(${left}) union all select value from json_each(${right})))`;
}

function aggregateArraySize(db: DbClient, array: SQL) {
	return coreStore(db) === "postgres"
		? sql`jsonb_array_length(${array})`
		: sql`json_array_length(${array})`;
}

/** Replace stale CMS links for the same slug while retaining a configured prefix and restrictions. */
export async function upsertCmsGatewayMember(
	db: DbQueryClient,
	organizationId: string,
	gatewayId: string,
	member: {
		appId: string;
		slug: string;
		connectionLabel: string;
		prefix: string;
	},
) {
	const apps = coreTable(db, schemaApps);
	const pg = coreStore(db) === "postgres";
	const path = ["mcpConfig", "aggregateApps"];
	const empty = pg ? sql`'[]'::jsonb` : sql`json('[]')`;
	const members = sql`case when ${jsonType(db, apps.metadata, path)} = 'array' then ${jsonRead(db, apps.metadata, path, "json")} else ${empty} end`;
	const value = sql`value`;
	const matches = sql`coalesce(${jsonRead(db, value, ["appId"])} = ${member.appId} OR ${jsonRead(db, value, ["slug"])} = ${member.slug}, false)`;
	const prefix = sql`nullif(${jsonRead(db, value, ["prefix"])}, '')`;
	const position = pg ? sql`position` : sql`key`;
	const fresh = pg
		? sql`jsonb_build_object('appId', ${member.appId}::text, 'slug', ${member.slug}::text, 'connectionLabel', ${member.connectionLabel}::text, 'prefix', ${member.prefix}::text)`
		: sql`json_object('appId', ${member.appId}, 'slug', ${member.slug}, 'connectionLabel', ${member.connectionLabel}, 'prefix', ${member.prefix})`;
	const routingPrefix = sql`coalesce(${prefix}, ${member.prefix})`;
	const stamped = pg
		? sql`value || ${fresh} || jsonb_build_object('prefix', ${routingPrefix}::text)`
		: sql`json_set(json_patch(value, ${fresh}), '$.prefix', ${routingPrefix})`;
	const updated = sql`(select ${stamped} from ${aggregateArrayRows(db, members)} where ${matches} order by (${prefix} is not null) desc, ${position} limit 1)`;
	const nextMember = sql`coalesce(${updated}, ${fresh})`;
	const remaining = aggregateArrayCollect(db, members, sql`not ${matches}`);
	const next = pg
		? sql`${remaining} || jsonb_build_array(${nextMember})`
		: sql`json_insert(${remaining}, '$[#]', json(${nextMember}))`;
	const metadata = pg
		? sql`jsonb_set(coalesce(${apps.metadata}, '{}'::jsonb), '{mcpConfig}', coalesce(nullif(${apps.metadata}->'mcpConfig', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('aggregateApps', ${next}))`
		: sql`json_set(coalesce(${apps.metadata}, '{}'), '$.mcpConfig.aggregateApps', json(${next}))`;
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
	const apps = coreTable(db, schemaApps);
	const { appId, slug } = member;
	const matches = aggregateAppEntryMatchesSql(db, member);
	const pg = coreStore(db) === "postgres";
	const members = aggregateArrayRead(db, apps.metadata, [
		"mcpConfig",
		"aggregateApps",
	]);
	const inactive = aggregateArrayRead(db, apps.metadata, [
		"mcpConfig",
		"inactiveAggregateApps",
	]);
	const stamp = pg
		? sql`value || jsonb_build_object('appId', ${appId}::text, 'slug', ${slug}::text)`
		: sql`json_set(json(value), '$.appId', ${appId}, '$.slug', ${slug})`;
	const activeMatches = aggregateArrayCollect(db, members, matches);
	const savedMatches = aggregateArrayCollect(db, inactive, matches, stamp);
	const stampedMembers = aggregateArrayCollect(
		db,
		members,
		sql`true`,
		sql`case when ${matches} then ${stamp} else ${pg ? sql`value` : sql`json(value)`} end`,
	);
	const filtered = aggregateArrayCollect(db, members, sql`not ${matches}`);
	const inactiveFiltered = aggregateArrayCollect(
		db,
		inactive,
		sql`not ${matches}`,
	);
	const fresh = pg
		? sql`jsonb_build_array(jsonb_build_object('appId', ${appId}::text, 'slug', ${slug}::text))`
		: sql`json_array(json_object('appId', ${appId}, 'slug', ${slug}))`;
	const restored = sql`case when ${aggregateArraySize(db, savedMatches)} > 0 then ${savedMatches} else ${fresh} end`;
	const next = enabled
		? sql`case when ${aggregateArraySize(db, activeMatches)} > 0 then ${stampedMembers} else ${aggregateArrayAppend(db, members, restored)} end`
		: filtered;
	const nextInactive = enabled
		? inactiveFiltered
		: sql`case when ${aggregateArraySize(db, activeMatches)} = 0 then ${inactive} else ${aggregateArrayAppend(db, inactiveFiltered, activeMatches)} end`;
	const metadata = pg
		? sql`jsonb_set(coalesce(${apps.metadata}, '{}'::jsonb), '{mcpConfig}', coalesce(nullif(${apps.metadata}->'mcpConfig', 'null'::jsonb), '{}'::jsonb) || jsonb_build_object('aggregateApps', ${next}, 'inactiveAggregateApps', ${nextInactive}), true)`
		: sql`json_set(coalesce(${apps.metadata}, '{}'), '$.mcpConfig.aggregateApps', json(${next}), '$.mcpConfig.inactiveAggregateApps', json(${nextInactive}))`;
	return db
		.update(apps)
		.set({
			metadata,
			updatedAt: new Date().toISOString(),
		})
		.where(and(eq(apps.id, gatewayId), eq(apps.organizationId, organizationId)))
		.returning({ id: apps.id });
}
