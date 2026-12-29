import { jsonRead } from "../../core-store/pg-sql";
import { workInteractionResponses } from "../../schema-pg/tables/work-interactions";
import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkInteraction,
	type WorkInteractionResponse,
} from "../../schema/work-interactions";

/** A resolved question can take a correction if a tedi auto reply resolved it. */
export async function findAutoReplyToCorrect(
	db: DbQueryClient,
	request: Pick<
		WorkInteraction,
		"orgId" | "id" | "status" | "kind" | "targetType"
	>,
): Promise<WorkInteractionResponse | null> {
	if (
		request.status !== "resolved" ||
		request.kind !== "question" ||
		request.targetType !== "user"
	)
		return null;
	const [row] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, request.orgId),
				eq(workInteractionResponses.interactionId, request.id),
				eq(workInteractionResponses.resolvesRequest, true),
				eq(workInteractionResponses.responderType, "tedi"),
				sql`${jsonRead(workInteractionResponses.metadata, ["draftOutcome"])}='auto'`,
			),
		)
		.limit(1);
	return row ?? null;
}

export async function getWorkInteractionResponse(
	db: DbQueryClient,
	p: { orgId: string; responseId: string },
): Promise<WorkInteractionResponse | null> {
	const [row] = await db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.id, p.responseId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function listWorkInteractionResponses(
	db: DbQueryClient,
	p: {
		orgId: string;
		interactionId: string;
		resolvedRequestVersion?: number;
		resolvesRequest?: boolean;
		limit?: number;
		afterRespondedAt?: string;
		afterId?: string;
	},
) {
	return db
		.select()
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.interactionId, p.interactionId),
				p.resolvedRequestVersion === undefined
					? undefined
					: eq(
							workInteractionResponses.resolvedRequestVersion,
							p.resolvedRequestVersion,
						),
				p.resolvesRequest === undefined
					? undefined
					: eq(workInteractionResponses.resolvesRequest, p.resolvesRequest),
				p.afterRespondedAt
					? sql`(${workInteractionResponses.respondedAt}>${p.afterRespondedAt} OR (${workInteractionResponses.respondedAt}=${p.afterRespondedAt} AND ${workInteractionResponses.id}>${p.afterId ?? ""}))`
					: undefined,
			),
		)
		.orderBy(workInteractionResponses.respondedAt, workInteractionResponses.id)
		.limit(Math.min(p.limit ?? 100, 500));
}
