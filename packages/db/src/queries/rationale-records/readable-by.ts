import { and, eq, isNotNull, or, sql, type SQL } from "drizzle-orm";
import { TEDI_MEMORY_REFLECTION_SESSION_PREFIX } from "@tedix/api-contract/schemas/tedi-memory";
import { anyIds } from "../../core-store/pg-sql";
import type { DbClient } from "../../client";
import {
	kernelConversationGrants,
	kernelConversations,
	kernelRuntimeRuns,
} from "../../schema-pg/tables/kernel";
import { tediRationaleRecords, tedis } from "../../schema-pg/tables/tedis";
import { osWorkspaces } from "../../schema-pg/tables/workspaces";
import {
	openWorkspaceIds,
	osWorkspaceVisibleToPredicate,
	type OsWorkspaceViewer,
} from "../os-workspaces/workspaces";

/**
 * Who a decision is read for. A person reads as themself. `EVERYONE_READER`
 * is for text more than one person will see: a tedi's instructions, shared
 * summaries, a tedi answering anybody who asks.
 */
export type DecisionReader = OsWorkspaceViewer;
export const EVERYONE_READER: DecisionReader = { userIds: [] };

/** Origins the whole organization can open: tasks, projects, mail, factories, schedules. */
export const ORGANIZATION_ORIGIN =
	"^(work|commitments|interaction-review|continuity|email|factory|factory-lane|agent-run-supervision):|^agent:main:(delegation-|repository-observer:|cron:)|^core-memory-reflection:.*:run$";

/**
 * The sessions behind Home chats these people were given. A session is named
 * after the hash of its chat, as `delegationSessionKeyForDispatch` makes it.
 */
export function openChatSessions(reader: DecisionReader): SQL {
	return chatSessions(grantedTo(reader));
}

function grantedTo(reader: DecisionReader): SQL {
	const userIds = [...new Set(reader.userIds)];
	return userIds.length
		? anyIds(kernelConversationGrants.granteeDescopeUserId, userIds)
		: sql`false`;
}

function chatSessions(granted: SQL): SQL {
	const grants = kernelConversationGrants;
	return sql`(SELECT 'agent:main:chat-' || left(encode(sha256(convert_to(${grants.conversationId}, 'UTF8')), 'hex'), 32) FROM ${grants} WHERE ${granted})`;
}

/**
 * Whether a session is known to be a chat this reader cannot open. A personal
 * tedi's records are its owner's, except those from another person's chat: it
 * may have answered others before it was made personal.
 */
function anotherPersonsSession(session: SQL, reader: DecisionReader): SQL {
	return sql`CASE
		WHEN ${session} LIKE 'workspace:%' THEN split_part(${session}, ':', 2) IN (SELECT ${osWorkspaces.id} FROM ${osWorkspaces} WHERE NOT coalesce(${osWorkspaceVisibleToPredicate(reader)}, false))
		WHEN ${session} LIKE 'agent:main:chat-%' THEN ${session} NOT IN ${openChatSessions(reader)} AND ${session} IN ${chatSessions(sql`true`)}
		ELSE false
	END`;
}

/**
 * Of a personal tedi's conversations, the ones known to be somebody else's
 * chat. Everything else is its owner's.
 */
export async function anotherPersonsChatSessions(
	db: DbClient,
	conversationIds: readonly (string | null | undefined)[],
	owner: DecisionReader,
): Promise<Set<string>> {
	const ids = [
		...new Set(
			conversationIds.filter((id) =>
				/workspace:|agent:main:chat-/.test(id ?? ""),
			),
		),
	] as string[];
	if (!ids.length) return new Set();
	const session = sql`substring(c.id from '(?:^|:)((?:workspace:|agent:main:chat-).*)$')`;
	const rows = await db
		.select({ id: sql<string>`c.id`.as("id") })
		.from(sql`unnest(${sql.param(ids)}::text[]) AS c(id)`)
		.where(anotherPersonsSession(session, owner));
	return new Set(rows.map((row) => row.id));
}

/**
 * Of these runs, the ones a Home chat the reader cannot open handed to the
 * tedi. Such a run can sit in the tedi's general conversation, whose name does
 * not say so. A run that cannot be traced to a person's chat is not returned.
 */
export async function closedHomeRuns(
	db: DbClient,
	organizationId: string,
	runIds: readonly (string | null | undefined)[],
	reader: DecisionReader,
	/** The reader owns the personal tedi: only another person's chat closes. */
	owner = false,
): Promise<Set<string>> {
	const ids = [...new Set(runIds.filter((id): id is string => Boolean(id)))];
	if (!ids.length) return new Set();
	const grants = kernelConversationGrants;
	const granted = (to: SQL) =>
		sql`EXISTS (SELECT 1 FROM ${grants} WHERE ${grants.organizationId} = ${kernelRuntimeRuns.organizationId} AND ${grants.conversationId} = ${kernelRuntimeRuns.conversationId} AND ${to})`;
	const rows = await db
		.select({ childRunId: kernelRuntimeRuns.childRunId })
		.from(kernelRuntimeRuns)
		.innerJoin(
			kernelConversations,
			and(
				eq(
					kernelConversations.organizationId,
					kernelRuntimeRuns.organizationId,
				),
				eq(
					kernelConversations.conversationId,
					kernelRuntimeRuns.conversationId,
				),
			),
		)
		.where(
			and(
				eq(kernelRuntimeRuns.organizationId, organizationId),
				anyIds(kernelRuntimeRuns.childRunId, ids),
				eq(kernelConversations.origin, "human"),
				sql`NOT ${granted(grantedTo(reader))}`,
				owner ? granted(sql`true`) : undefined,
			),
		);
	return new Set(rows.flatMap((row) => row.childRunId ?? []));
}

/**
 * Of these runtime conversations, the ones that hold a chat the reader cannot
 * open. The memory look-back quotes the chats it reads, so nobody opens it.
 */
export async function closedChatSessions(
	db: DbClient,
	conversationIds: readonly (string | null | undefined)[],
	reader: DecisionReader,
): Promise<Set<string>> {
	const closed = new Set<string>();
	const workspaceOf = new Map<string, string>();
	const chats: string[] = [];
	for (const id of new Set(conversationIds)) {
		if (!id) continue;
		const workspaceId = /(?:^|:)workspace:([^:]+)/.exec(id)?.[1];
		if (workspaceId) workspaceOf.set(id, workspaceId);
		else if (id.includes("agent:main:chat-")) chats.push(id);
		else if (
			id.includes(TEDI_MEMORY_REFLECTION_SESSION_PREFIX) &&
			!id.endsWith(":run")
		)
			closed.add(id);
	}
	const [workspaces, sessions] = await Promise.all([
		workspaceOf.size
			? db
					.select({ id: osWorkspaces.id })
					.from(osWorkspaces)
					.where(
						and(
							anyIds(osWorkspaces.id, [...new Set(workspaceOf.values())]),
							osWorkspaceVisibleToPredicate(reader),
						),
					)
			: [],
		chats.length
			? db
					.select({ id: sql<string>`c.id`.as("id") })
					.from(sql`unnest(${sql.param(chats)}::text[]) AS c(id)`)
					.where(
						sql`substring(c.id from 'agent:main:chat-.*$') IN ${openChatSessions(reader)}`,
					)
			: [],
	]);
	const open = new Set([...workspaces, ...sessions].map((row) => row.id));
	for (const [id, workspaceId] of workspaceOf)
		if (!open.has(workspaceId)) closed.add(id);
	for (const id of chats) if (!open.has(id)) closed.add(id);
	return closed;
}

/**
 * A decision is read by the people who can open where it came from. One from
 * a workspace chat follows that workspace, also after it is shared, made
 * private or deleted. One from a personal tedi is its owner's, unless it came
 * from somebody else's chat. An origin this
 * does not know is read by nobody else, so a new kind of chat starts hidden.
 */
export function decisionReadableBy(reader: DecisionReader): SQL {
	const record = tediRationaleRecords;
	const origin = sql`(${record.evidence} ->> 'sourceSessionId')`;
	const userIds = [...new Set(reader.userIds)];
	const personalTedis = (owned: SQL) =>
		sql`(SELECT ${tedis.id} FROM ${tedis} WHERE ${and(eq(tedis.scope, "personal"), owned)})`;
	return or(
		userIds.length
			? sql`${record.tediId} IN ${personalTedis(anyIds(tedis.ownerUserId, userIds))} AND NOT coalesce(${anotherPersonsSession(origin, reader)}, false)`
			: undefined,
		and(
			sql`${record.tediId} NOT IN ${personalTedis(isNotNull(tedis.ownerUserId))}`,
			sql`CASE
				WHEN ${origin} LIKE 'workspace:%' THEN split_part(${origin}, ':', 2) IN ${openWorkspaceIds(reader)}
				WHEN ${record.runId} LIKE '%:guest:%' THEN false
				WHEN ${origin} LIKE 'agent:main:chat-%' THEN ${origin} IN ${openChatSessions(reader)}
				WHEN ${origin} LIKE 'workspace-reminder:%' THEN false
				-- A schedule may name any session; its run says it was a schedule.
				WHEN ${record.runId} LIKE '%:cron:%' THEN true
				WHEN ${record.workItemId} IS NOT NULL THEN true
				WHEN ${origin} IS NULL THEN ${record.runId} IS NOT NULL
				ELSE ${origin} ~ ${ORGANIZATION_ORIGIN}
			END`,
		),
	)!;
}
