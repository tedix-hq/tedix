import { sql } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";

export type OlderHomeChatCounts = {
	organizationId: string;
	chats: number;
	messages: number;
	archived: number;
	/** A run or a passed-on approval is open. */
	waiting: number;
	sharedWithNamedPeople: number;
	/** No access rows: everyone in the organization can open the chat. */
	withoutSharingRecord: number;
	madeInTedixOs: number;
	madeInCommandLine: number;
	/** Opened by the server for a followed provider event. */
	madeForEvent: number;
	madeByAgentOrScript: number;
};

/** Organizations per call: their rows fit in one receipt on the Work Item. */
const ORGANIZATIONS_PER_PAGE = 8;
const COUNT_BUDGET_MS = 5_000;

/**
 * Counts of the chats kept in the core store, one row per organization that
 * has any. Deleted chats and workspace chats are not counted. Reads no title
 * and returns no text.
 */
export async function readOlderHomeChats(
	db: DbQueryClient,
	input: { afterOrganizationId?: string },
): Promise<{
	rows: OlderHomeChatCounts[];
	complete: boolean;
	nextCursor: string | null;
}> {
	const counted = await withinStatementBudget(
		db,
		db
			.select({
				organizationId: sql<string>`organization_id`,
				chats: sql<number>`chats`,
				messages: sql<number>`messages`.mapWith(Number),
				archived: sql<number>`archived`,
				waiting: sql<number>`waiting`,
				sharedWithNamedPeople: sql<number>`shared`,
				withoutSharingRecord: sql<number>`unrecorded`,
				madeInTedixOs: sql<number>`tedix_os`,
				madeInCommandLine: sql<number>`command_line`,
				madeForEvent: sql<number>`for_event`,
				madeByAgentOrScript: sql<number>`agent_or_script`,
			})
			.from(
				sql`(WITH page AS (
					SELECT o.id FROM organizations o
					WHERE o.id > ${input.afterOrganizationId ?? ""}
						AND EXISTS (SELECT 1 FROM kernel_conversations c
							WHERE c.organization_id = o.id AND c.deleted_at IS NULL
								AND c.conversation_id NOT LIKE 'ws:%')
					ORDER BY o.id LIMIT ${ORGANIZATIONS_PER_PAGE + 1}
				), grants AS (
					SELECT g.organization_id, g.conversation_id,
						bool_or(g.access <> 'owner') AS shared
					FROM kernel_conversation_grants g JOIN page ON page.id = g.organization_id
					GROUP BY 1, 2
				), waiting AS (
					SELECT r.organization_id, r.conversation_id
					FROM kernel_runtime_runs r JOIN page ON page.id = r.organization_id
					WHERE r.status = 'requires_approval'
					UNION
					SELECT m.organization_id, m.parent_conversation_id
					FROM kernel_home_approval_mirrors m JOIN page ON page.id = m.organization_id
					WHERE m.cleared_at IS NULL AND m.status IN ('pending', 'escalated')
				), events AS (
					SELECT DISTINCT s.organization_id, s.wake_conversation_id AS conversation_id
					FROM provider_event_subscriptions s JOIN page ON page.id = s.organization_id
					WHERE s.wake_conversation_id IS NOT NULL
				), chat AS (
					SELECT c.organization_id, c.message_count, c.archived_at,
						g.conversation_id IS NULL AS unrecorded,
						coalesce(g.shared, false) AS shared,
						w.conversation_id IS NOT NULL AS waiting,
						CASE
							WHEN e.conversation_id IS NOT NULL THEN 'event'
							WHEN c.conversation_id LIKE 'home:cli:%' THEN 'cli'
							WHEN c.origin = 'human' AND (c.conversation_id = 'home:main'
								OR c.conversation_id LIKE 'home:os:%'
								OR c.conversation_id ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$') THEN 'os'
							ELSE 'other'
						END AS maker
					FROM kernel_conversations c JOIN page ON page.id = c.organization_id
					LEFT JOIN grants g USING (organization_id, conversation_id)
					LEFT JOIN waiting w USING (organization_id, conversation_id)
					LEFT JOIN events e USING (organization_id, conversation_id)
					WHERE c.deleted_at IS NULL AND c.conversation_id NOT LIKE 'ws:%'
				)
				SELECT organization_id, count(*)::int AS chats,
					sum(message_count) AS messages,
					(count(*) FILTER (WHERE archived_at IS NOT NULL))::int AS archived,
					(count(*) FILTER (WHERE waiting))::int AS waiting,
					(count(*) FILTER (WHERE shared))::int AS shared,
					(count(*) FILTER (WHERE unrecorded))::int AS unrecorded,
					(count(*) FILTER (WHERE maker = 'os'))::int AS tedix_os,
					(count(*) FILTER (WHERE maker = 'cli'))::int AS command_line,
					(count(*) FILTER (WHERE maker = 'event'))::int AS for_event,
					(count(*) FILTER (WHERE maker = 'other'))::int AS agent_or_script
				FROM chat GROUP BY organization_id) AS counted`,
			)
			.orderBy(sql`organization_id`),
		COUNT_BUDGET_MS,
	);
	const page = counted.slice(0, ORGANIZATIONS_PER_PAGE);
	const more = counted.length > ORGANIZATIONS_PER_PAGE;
	return {
		rows: page,
		complete: !more,
		nextCursor: more ? page.at(-1)!.organizationId : null,
	};
}
