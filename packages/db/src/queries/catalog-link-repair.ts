/**
 * Work 537b7e53: the reviewed one-time repair of 116 apps whose catalog link
 * names a missing entry. The caller supplies the reviewed rows; every count
 * below is part of the approval, so a different one raises and keeps nothing.
 */
import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export interface CatalogLinkRepairPlan {
	/** A follows its base app, B moves to the entry with its address, C gets a new entry. */
	links: { app_id: string; old_id: string; new_id: string; grp: string }[];
	/** The new hidden entries of group C. */
	entries: { id: string; name: string; tool_source: string }[];
	/** The entries of group B, with the address and status they were reviewed on. */
	targets: { id: string; endpoint_hash: string; status: string }[];
}

export interface BrokenCatalogLink {
	appId: string;
	slug: string;
	organizationId: string | null;
	sourceAppId: string | null;
	catalogAppId: string;
	updatedAt: string | null;
}

/** Counts read inside the repair's own transaction. */
export type CatalogLinkRepairCounts = Record<
	| "appsFollowingBaseApp"
	| "appsMovedToSameAddress"
	| "appsGivenNewEntry"
	| "entriesAdded"
	| "brokenLinksBefore"
	| "brokenLinksAfter"
	| "linkedApps"
	| "disabledEntriesWithoutSlug",
	number
>;

const BROKEN_LINK = sql`a.catalog_app_id IS NOT NULL
	AND NOT EXISTS (SELECT 1 FROM catalog.app_catalog c WHERE c.id = a.catalog_app_id)`;

/** The state of all catalog links now, counted apart from the repair. */
export async function countCatalogLinks(
	db: DbQueryClient,
	createdSince: string,
): Promise<{
	brokenLinks: number;
	linkedApps: number;
	linkedAppsCreatedSince: number;
	disabledEntriesWithoutSlug: number;
}> {
	const [counts] = (await db.all(sql`
		SELECT (count(*) FILTER (WHERE ${BROKEN_LINK}))::int AS "brokenLinks",
			count(*)::int AS "linkedApps",
			(count(*) FILTER (WHERE a.created_at >= ${createdSince}))::int AS "linkedAppsCreatedSince",
			(SELECT count(*) FROM catalog.app_catalog WHERE status = 'DISABLED' AND slug IS NULL)::int AS "disabledEntriesWithoutSlug"
		FROM public.apps a WHERE a.catalog_app_id IS NOT NULL`)) as Awaited<
		ReturnType<typeof countCatalogLinks>
	>[];
	return counts!;
}

/** Every app whose catalog link names a missing entry. */
export async function listBrokenCatalogLinks(
	db: DbQueryClient,
): Promise<BrokenCatalogLink[]> {
	return (await db.all(sql`
		SELECT a.id AS "appId", a.slug, a.organization_id AS "organizationId",
			a.source_app_id AS "sourceAppId", a.catalog_app_id AS "catalogAppId",
			a.updated_at AS "updatedAt"
		FROM public.apps a WHERE ${BROKEN_LINK} ORDER BY a.id`)) as BrokenCatalogLink[];
}

/**
 * Applies the plan as one atomic batch. Postgres refuses LOCK TABLE and
 * ignores SET LOCAL where it sees no transaction block, which can include a
 * batch, so the lock runs inside DO and the limits use set_config.
 */
export async function applyCatalogLinkRepair(
	db: DbQueryClient,
	plan: CatalogLinkRepairPlan,
): Promise<CatalogLinkRepairCounts> {
	const results = await db.batch([
		db.run(sql`SELECT set_config('lock_timeout', '5s', true) AS lock_limit,
			set_config('statement_timeout', '10s', true) AS statement_limit`),
		db.run(sql`DO $$ BEGIN
			LOCK TABLE public.apps, catalog.app_catalog IN SHARE ROW EXCLUSIVE MODE;
		END $$`),
		db.run(
			sql`CREATE TEMP TABLE plan (app_id text PRIMARY KEY, old_id text NOT NULL, new_id text NOT NULL, grp text NOT NULL) ON COMMIT DROP`,
		),
		db.run(sql`INSERT INTO plan SELECT * FROM jsonb_to_recordset(${JSON.stringify(plan.links)}::jsonb)
			AS x(app_id text, old_id text, new_id text, grp text)`),
		db.run(
			sql`CREATE TEMP TABLE new_entry (id text PRIMARY KEY, name text NOT NULL, tool_source text NOT NULL) ON COMMIT DROP`,
		),
		db.run(sql`INSERT INTO new_entry SELECT * FROM jsonb_to_recordset(${JSON.stringify(plan.entries)}::jsonb)
			AS x(id text, name text, tool_source text)`),
		db.run(
			sql`CREATE TEMP TABLE target (id text PRIMARY KEY, endpoint_hash text NOT NULL, status text NOT NULL) ON COMMIT DROP`,
		),
		db.run(sql`INSERT INTO target SELECT * FROM jsonb_to_recordset(${JSON.stringify(plan.targets)}::jsonb)
			AS x(id text, endpoint_hash text, status text)`),
		db.run(
			sql`CREATE TEMP TABLE link_before ON COMMIT DROP AS SELECT id, catalog_app_id FROM public.apps`,
		),
		// Stop if production no longer looks as reviewed.
		db.run(sql`DO $$
			DECLARE n bigint;
			BEGIN
				SELECT count(*) INTO n FROM public.apps a WHERE ${BROKEN_LINK};
				IF n <> 116 THEN RAISE EXCEPTION 'expected 116 broken links, found %', n; END IF;
				SELECT count(*) INTO n FROM plan p JOIN public.apps a ON a.id = p.app_id AND a.catalog_app_id = p.old_id
					WHERE NOT EXISTS (SELECT 1 FROM catalog.app_catalog c WHERE c.id = p.old_id);
				IF n <> 116 THEN RAISE EXCEPTION 'expected 116 planned apps unchanged, found %', n; END IF;
				SELECT count(*) INTO n FROM plan p JOIN public.apps a ON a.id = p.app_id JOIN public.apps b ON b.id = a.source_app_id
					WHERE p.grp = 'A' AND b.catalog_app_id = p.new_id;
				IF n <> 30 THEN RAISE EXCEPTION 'expected 30 installs to follow their base app, found %', n; END IF;
				SELECT count(*) INTO n FROM plan p WHERE p.grp IN ('A', 'B')
					AND EXISTS (SELECT 1 FROM catalog.app_catalog c WHERE c.id = p.new_id AND c.status <> 'SUPPRESSED');
				IF n <> 49 THEN RAISE EXCEPTION 'expected 49 links to existing entries, found %', n; END IF;
				SELECT count(*) INTO n FROM target t JOIN catalog.app_catalog c ON c.id = t.id AND c.mcp_endpoint_hash = t.endpoint_hash AND c.status = t.status
					WHERE EXISTS (SELECT 1 FROM plan p WHERE p.grp = 'B' AND p.new_id = t.id);
				IF n <> 9 THEN RAISE EXCEPTION 'expected 9 group B entries with the reviewed endpoint and status, found %', n; END IF;
				SELECT count(*) INTO n FROM public.apps a JOIN target t ON t.id = a.catalog_app_id;
				IF n <> 0 THEN RAISE EXCEPTION 'group B entries already used by another app: %', n; END IF;
				SELECT count(*) INTO n FROM catalog.app_catalog c JOIN new_entry e ON e.id = c.id;
				IF n <> 0 THEN RAISE EXCEPTION 'new entry ids already in use: %', n; END IF;
			END $$`),
		// Hidden entries: disabled, not listed, no slug, no endpoint.
		db.run(sql`INSERT INTO catalog.app_catalog (id, name, connector_type, status, is_discoverable, tool_source, last_synced_at)
			SELECT id, name, 'MCP', 'DISABLED', false, tool_source, to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
			FROM new_entry`),
		// The only write to apps: one update per app.
		db.run(sql`UPDATE public.apps a SET catalog_app_id = p.new_id
			FROM plan p WHERE p.app_id = a.id AND a.catalog_app_id = p.old_id`),
		// Check the result; raising here undoes both writes.
		db.run(sql`DO $$
			DECLARE n bigint;
			BEGIN
				SELECT count(*) INTO n FROM public.apps a WHERE ${BROKEN_LINK};
				IF n <> 0 THEN RAISE EXCEPTION 'broken links left: %', n; END IF;
				SELECT count(*) INTO n FROM public.apps a JOIN link_before b USING (id) WHERE a.catalog_app_id IS DISTINCT FROM b.catalog_app_id;
				IF n <> 116 THEN RAISE EXCEPTION 'expected 116 changed links, found %', n; END IF;
				SELECT count(*) INTO n FROM public.apps a JOIN plan p ON p.app_id = a.id AND a.catalog_app_id = p.new_id;
				IF n <> 116 THEN RAISE EXCEPTION 'expected 116 apps on their planned entry, found %', n; END IF;
				SELECT count(*) INTO n FROM public.apps i JOIN public.apps b ON b.id = i.source_app_id JOIN plan p ON p.app_id = i.id
					WHERE i.catalog_app_id IS DISTINCT FROM b.catalog_app_id;
				IF n <> 0 THEN RAISE EXCEPTION 'installs that differ from their base app: %', n; END IF;
				SELECT count(*) INTO n FROM catalog.app_catalog c JOIN new_entry e ON e.id = c.id AND c.status = 'DISABLED' AND NOT c.is_discoverable;
				IF n <> 28 THEN RAISE EXCEPTION 'expected 28 hidden entries, found %', n; END IF;
			END $$`),
		db.all(sql`
			WITH moved AS (
				SELECT p.grp FROM plan p JOIN link_before b ON b.id = p.app_id
				JOIN public.apps a ON a.id = p.app_id AND a.catalog_app_id = p.new_id
				WHERE a.catalog_app_id IS DISTINCT FROM b.catalog_app_id
			)
			SELECT (SELECT count(*) FROM moved WHERE grp = 'A')::int AS "appsFollowingBaseApp",
				(SELECT count(*) FROM moved WHERE grp = 'B')::int AS "appsMovedToSameAddress",
				(SELECT count(*) FROM moved WHERE grp = 'C')::int AS "appsGivenNewEntry",
				(SELECT count(*) FROM new_entry e JOIN catalog.app_catalog c ON c.id = e.id)::int AS "entriesAdded",
				(SELECT count(*) FROM link_before a WHERE ${BROKEN_LINK})::int AS "brokenLinksBefore",
				(SELECT count(*) FROM public.apps a WHERE ${BROKEN_LINK})::int AS "brokenLinksAfter",
				(SELECT count(*) FROM public.apps WHERE catalog_app_id IS NOT NULL)::int AS "linkedApps",
				(SELECT count(*) FROM catalog.app_catalog WHERE status = 'DISABLED' AND slug IS NULL)::int AS "disabledEntriesWithoutSlug"`),
	]);
	return (results.at(-1) as CatalogLinkRepairCounts[])[0]!;
}
