import { sql } from "drizzle-orm";
import type { PreflightCheck } from "./types";

/**
 * Work 1c63ae3f: stored rows that can still reach an older-data branch in
 * apps/api. A branch whose count is zero, and that no current writer feeds,
 * can be deleted.
 */
export function apiBranchChecks(): PreflightCheck[] {
	const feed = sql`(f.metadata -> 'learningFeed')`;
	const current = sql`(f.archived_at IS NULL AND f.valid_to IS NULL)`;
	const lifecycle = sql`(f.metadata -> 'memoryLifecycle')`;
	return [
		{
			check: "rules inside learned lessons",
			statement: sql`SELECT count(*)::int AS rules, count(*) FILTER (WHERE ${current})::int AS current,
				count(*) FILTER (WHERE coalesce(r.value ->> 'key', '') = '')::int AS "withoutKey",
				count(*) FILTER (WHERE ${current} AND coalesce(r.value ->> 'key', '') = '')::int AS "currentWithoutKey",
				count(*) FILTER (WHERE ${current} AND jsonb_typeof(r.value -> 'eventIds') IS DISTINCT FROM 'array')::int AS "currentWithoutEvents",
				count(*) FILTER (WHERE ${current} AND jsonb_typeof(r.value -> 'sessions') IS DISTINCT FROM 'number')::int AS "currentWithoutSessions",
				count(*) FILTER (WHERE ${current} AND coalesce(r.value ->> 'createdAt', '') = '')::int AS "currentWithoutCreatedAt"
				FROM memory_facts AS f
				CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(${feed} -> 'rules') = 'array'
					THEN ${feed} -> 'rules' ELSE '[]'::jsonb END) AS r(value)
				WHERE ${feed} IS NOT NULL`,
		},
		{
			check: "learned lessons by age of their record",
			statement: sql`SELECT count(*)::int AS lessons, count(*) FILTER (WHERE ${current})::int AS current,
				count(*) FILTER (WHERE jsonb_typeof(f.metadata -> 'memoryAdapterRevisions') IS DISTINCT FROM 'array')::int AS "withoutRevision",
				max(f.created_at) FILTER (WHERE jsonb_typeof(f.metadata -> 'memoryAdapterRevisions') IS DISTINCT FROM 'array') AS "withoutRevisionNewestAt"
				FROM memory_facts AS f WHERE ${feed} IS NOT NULL`,
		},
		{
			check: "reviewed rules without a recorded approval",
			statement: sql`SELECT count(*)::int AS reviewed,
				count(*) FILTER (WHERE ${lifecycle} #>> '{approval,actorId}' IS NULL)::int AS "withoutApproval",
				count(*) FILTER (WHERE ${lifecycle} #>> '{approval,actorId}' IS NULL AND f.archived_at IS NULL
					AND f.review_status = 'confirmed' AND f.status = 'active')::int AS "activeWithoutApproval"
				FROM memory_facts AS f WHERE f.visibility IS DISTINCT FROM 'private'
					AND ${lifecycle} #>> '{lastReview,actorId}' IS NOT NULL`,
		},
		{
			check: "archived skills that still declare a running schedule",
			statement: sql`SELECT count(*)::int AS archived,
				count(*) FILTER (WHERE content ~ '\\n  schedule:' AND content !~ '\\n    enabled: false')::int AS "scheduleOn"
				FROM skill_entries WHERE lifecycle_state = 'archived'`,
		},
		{
			check: "factories without a slug",
			statement: sql`SELECT count(*)::int AS factories,
				count(*) FILTER (WHERE coalesce(metadata #>> '{factory,slug}', '') = '')::int AS "withoutSlug"
				FROM projects WHERE jsonb_typeof(metadata -> 'factory') = 'object'`,
		},
		{
			check: "app runs started with a reusable key",
			statement: sql`SELECT count(*)::int AS runs, count(*) FILTER (WHERE substr(id, 15, 1) = '8')::int AS keyed,
				max(created_at) FILTER (WHERE substr(id, 15, 1) = '8') AS "keyedNewestAt"
				FROM os_gadget_executions`,
		},
		{
			check: "connection providers without a recorded registration",
			statement: sql`SELECT count(*)::int AS providers,
				count(*) FILTER (WHERE registration_provenance IS NULL)::int AS "withoutRegistration"
				FROM connection_providers`,
		},
		{
			check: "worker logs saved without their chat",
			statement: sql`SELECT count(*)::int AS logs, max(created_at) AS "newestAt"
				FROM tedi_artifacts WHERE kind = 'log' AND conversation_id IS NULL AND access_classification = 'runtime_private'
					AND metadata ->> 'source' = 'workstation_process' AND metadata ->> 'producer' = 'workstation-adapter'`,
		},
	];
}
