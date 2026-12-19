import { and, eq, isNull, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { kernelConversations } from "../schema/kernel-conversations";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { kernelRequests } from "../schema/kernel-requests";
import type { PersonalHomeOwner } from "./durable-sqlite/personal-home-rpc";

/** Only live, no-workspace conversations tied to one personal Home owner are in the pilot. */
export async function findPersonalHomeOwner(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string },
): Promise<PersonalHomeOwner | undefined> {
	const requests = coreTable(db, kernelRequests);
	const conversations = coreTable(db, kernelConversations);
	const runs = coreTable(db, kernelRuntimeRuns);
	const owners = await db
		.selectDistinct({ userId: requests.ownerUserId })
		.from(conversations)
		.innerJoin(
			runs,
			and(
				eq(runs.organizationId, conversations.organizationId),
				eq(runs.conversationId, conversations.conversationId),
			),
		)
		// D1 walks the conversation's indexed runs and probes the request PK.
		.crossJoin(requests)
		.where(
			and(
				eq(conversations.organizationId, input.organizationId),
				eq(conversations.conversationId, input.conversationId),
				isNull(conversations.workspaceId),
				isNull(conversations.deletedAt),
				eq(requests.id, sql`'home:' || ${runs.id}`),
				eq(requests.sourceKind, "home"),
				eq(requests.sourceId, runs.id),
				eq(requests.organizationId, runs.organizationId),
				eq(requests.conversationId, runs.conversationId),
			),
		)
		.limit(2);
	if (owners.length === 1 && owners[0]!.userId) {
		return { organizationId: input.organizationId, userId: owners[0]!.userId };
	}
}
