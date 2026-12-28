import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

/**
 * Work 1c63ae3f: current learned lessons whose rules can still reach an
 * older-data branch in apps/api. A branch whose count is zero, and that no
 * current writer feeds, can be deleted.
 */
export function apiBranchChecks(): PreflightCheck[] {
	const rule = (missing: string) =>
		sql`count(*) FILTER (WHERE jsonb_path_exists(f.metadata, ${sql.raw(`'$.learningFeed.rules[*] ? (${missing})'`)}))::int`;
	return [
		{
			check: "current learned lessons with older rules",
			statement: sql`SELECT count(*)::int AS lessons,
				count(*) FILTER (WHERE jsonb_path_exists(f.metadata, '$.learningFeed.rules[0]'))::int AS "withRules",
				${rule("!exists(@.key)")} AS "withoutKey",
				${rule("!exists(@.eventIds[0])")} AS "withoutEvents",
				${rule("!exists(@.sessions)")} AS "withoutSessions",
				${rule("!exists(@.createdAt)")} AS "withoutCreatedAt",
				count(*) FILTER (WHERE NOT jsonb_path_exists(f.metadata, '$.memoryAdapterRevisions[0]'))::int AS "withoutRevision"
				FROM organizations AS o JOIN memory_facts AS f ON f.organization_id = o.id
				WHERE f.topic_key COLLATE "C" >= 'learning-feed:' AND f.topic_key COLLATE "C" < 'learning-feed;'
					AND f.topic_key IS NOT NULL AND f.archived_at IS NULL AND f.valid_to IS NULL`,
		},
	];
}
