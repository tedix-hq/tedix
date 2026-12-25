import { and, inArray, isNull } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import {
	externalAgentSessions,
	workInteractionResponses,
} from "../schema-pg/core";

const CHUNK = 500;

async function countChunks(
	ids: string[],
	count: (chunk: string[]) => Promise<number>,
) {
	let total = 0;
	for (let at = 0; at < ids.length; at += CHUNK)
		total += await count(ids.slice(at, at + CHUNK));
	return total;
}

/** Of these sessions, closed in an organization store, how many Postgres still has open. */
export function countOpenSessions(db: DbQueryClient, sessionIds: string[]) {
	return countChunks(sessionIds, async (chunk) => {
		const rows = await db
			.select({ id: externalAgentSessions.id })
			.from(externalAgentSessions)
			.where(
				and(
					inArray(externalAgentSessions.id, chunk),
					isNull(externalAgentSessions.endedAt),
				),
			);
		return rows.length;
	});
}

/** Of these replies, waiting in an organization store, how many Postgres does not have. */
export function countMissingResponses(
	db: DbQueryClient,
	responseIds: string[],
) {
	return countChunks(responseIds, async (chunk) => {
		const rows = await db
			.select({ id: workInteractionResponses.id })
			.from(workInteractionResponses)
			.where(inArray(workInteractionResponses.id, chunk));
		return chunk.length - rows.length;
	});
}
