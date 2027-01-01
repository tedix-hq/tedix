import { and, desc, eq, sql } from "drizzle-orm";
import { pgTextArray } from "../core-store/pg-sql";
import { announceUnreadChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { userConfigs } from "../schema-pg/tables/organizations";

type Person = { organizationId: string; userId: string };

const noticeNamespace = (organizationId: string) =>
	`os.chat-corrections:${organizationId}`;

export function workspaceChatCorrectionKey(person: Person, id: string) {
	return {
		userId: person.userId,
		namespace: noticeNamespace(person.organizationId),
		key: id,
	};
}

function unreadCorrections(person: Person) {
	return and(
		eq(userConfigs.userId, person.userId),
		eq(userConfigs.namespace, noticeNamespace(person.organizationId)),
		sql`${userConfigs.value}->>'read' IS NULL`,
	);
}

/** Project just the notice, never its private content or the resources it connects. */
export function listUnreadChatCorrections(
	db: DbQueryClient,
	person: Person,
	limit: number,
) {
	return db
		.select({ id: userConfigs.key, occurredAt: userConfigs.createdAt })
		.from(userConfigs)
		.where(unreadCorrections(person))
		.orderBy(desc(userConfigs.createdAt), desc(userConfigs.key))
		.limit(limit);
}

export async function markChatCorrectionsRead(
	db: DbQueryClient,
	person: Person,
	ids?: string[],
) {
	if (ids?.length === 0) return;
	const changed = await db
		.update(userConfigs)
		.set({
			value: sql`jsonb_set(${userConfigs.value}, '{read}', 'true'::jsonb)`,
		})
		.where(
			and(
				unreadCorrections(person),
				ids
					? sql`${userConfigs.key} = ANY(${pgTextArray(ids)}::text[])`
					: undefined,
			),
		)
		.returning({ id: userConfigs.id });
	if (changed.length)
		announceUnreadChange(person.organizationId, { userId: person.userId });
}
