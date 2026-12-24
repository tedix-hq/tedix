import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import type { PersonalHomeOwner } from "./durable-sqlite/personal-home-rpc";
import {
	kernelConversations,
	kernelRequests,
	kernelRuntimeRuns,
} from "../schema-pg/core";

/** Only live, no-workspace conversations tied to one personal Home owner are in the pilot. */
export async function findPersonalHomeOwner(
	db: DbQueryClient,
	input: { organizationId: string; conversationId: string },
): Promise<PersonalHomeOwner | undefined> {
	const requests = kernelRequests;
	const conversations = kernelConversations;
	const runs = kernelRuntimeRuns;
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
