import { booleanValue, jsonRead } from "../../core-store/pg-sql";
import { workInteractions, workItems } from "../../schema-pg/core";
import { COMMITMENT_REMINDER_SOURCE } from "@tedix/api-contract/utils/commitment-reminder";
import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { isReviewWork } from "./human-wait";
import { isProposalDigest } from "./proposal-digests";

/**
 * The first open request that keeps routing from changing the executor.
 * A coordination request addressed to an agent lane is not a person's answer
 * to wait for: on 16 Dec 2026 unanswered ones addressed to the t3 lane held
 * opencode Work (19 items, then 38) while the dispatcher admitted nothing.
 * On 18 Dec 2026 a system "Review your unanswered ask" question to a Codex
 * session at its usage limit held ready ops Work on any-local the same way.
 */
export function reassignmentWait(db: DbQueryClient, now: string) {
	const item = workItems;
	const request = workInteractions;
	const capabilityReroute = sql`coalesce((
		${jsonRead(item.metadata, ["runBlock", "version"], "number")} = ${item.version}
		AND ${jsonRead(item.metadata, ["runBlock", "kind"])} = 'capability'
		AND ${jsonRead(item.metadata, ["runBlock", "reroute"], "boolean")} = ${booleanValue(true)}
	), false)`;
	return sql<
		string | null
	>`CASE WHEN ${item.executorType} = 'external_agent' AND ${item.dispatchState} = 'ready'
		THEN (SELECT 'Reassignment is waiting on ' || ${request.kind}
		|| ' ' || ${request.id}
		|| CASE WHEN ${request.kind} = 'handoff' AND ${request.creatorType} = 'system'
			AND ${request.source} = 'work-run-block'
			AND ${request.prompt} LIKE 'Waiting for an executor with %' THEN ': ' ||
			left(split_part(split_part(${request.prompt}, ' (runner wrote:', 1), '. Review routing', 1), 240) ELSE '' END
		|| '. To withdraw it, run tedix work interaction-cancel ' || ${request.id}
		|| ' --input ''{"expectedRequestVersion":' || ${request.version} || '}'''
		FROM ${request} WHERE ${request.orgId} = ${item.orgId} AND ${request.workItemId} = ${item.id}
		AND ${request.status} = 'open' AND (${request.expiresAt} IS NULL OR ${request.expiresAt} > ${now})
		AND NOT ${isProposalDigest(db)}
		AND coalesce(${request.source}, '') <> ${COMMITMENT_REMINDER_SOURCE}
		AND NOT (${capabilityReroute} AND ${request.kind} = 'handoff' AND coalesce(${request.source}, '') = 'work-run-block')
		AND NOT (${isReviewWork(db)} AND coalesce(${request.source}, '') = 'deadline-decisions')
		AND NOT (${request.kind} IN ('coordination', 'question') AND coalesce(${request.targetType}, '') IN ('external_agent', 'tedi'))
		ORDER BY ${request.createdAt}, ${request.id} LIMIT 1) END`;
}
