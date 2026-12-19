import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, isNotNull } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workInteractionResponses as d1WorkInteractionResponses,
	type WorkInteraction,
	type WorkInteractionTargetType,
} from "../../schema/work-interactions";
import {
	DECISION_SOURCE_CHANGED,
	decisionSourcesCurrent,
} from "./decision-sources";
import { WorkControlError } from "./factory-validation";

export async function hasWorkInteractionDecisionEffect(
	db: DbQueryClient,
	p: { orgId: string; interactionId: string },
): Promise<boolean> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const [response] = await db
		.select({ id: workInteractionResponses.id })
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, p.orgId),
				eq(workInteractionResponses.interactionId, p.interactionId),
				isNotNull(
					jsonRead(db, workInteractionResponses.metadata, ["decisionEffect"]),
				),
			),
		)
		.limit(1);
	return response !== undefined;
}

async function hasStartedDecisionEffect(
	db: DbQueryClient,
	request: Pick<WorkInteraction, "orgId" | "id" | "version">,
	responder: { type: WorkInteractionTargetType; id: string },
	kind: string,
): Promise<boolean> {
	const workInteractionResponses = coreTable(db, d1WorkInteractionResponses);
	const effectKindPath = ["decisionEffect", "kind"];
	const [claim] = await db
		.select({ id: workInteractionResponses.id })
		.from(workInteractionResponses)
		.where(
			and(
				eq(workInteractionResponses.orgId, request.orgId),
				eq(workInteractionResponses.interactionId, request.id),
				eq(workInteractionResponses.resolvedRequestVersion, request.version),
				eq(workInteractionResponses.responderType, responder.type),
				eq(workInteractionResponses.responderId, responder.id),
				eq(
					jsonRead(db, workInteractionResponses.metadata, [
						"decisionEffect",
						"status",
					]),
					"started",
				),
				eq(
					jsonType(db, workInteractionResponses.metadata, effectKindPath),
					"string",
				),
				eq(
					jsonRead(db, workInteractionResponses.metadata, effectKindPath),
					kind,
				),
			),
		)
		.limit(1);
	return claim !== undefined;
}

/** Validate sources for resolutions and effect starts, and report whether this response is either. */
export async function validateResponseDecisionSources(
	db: DbQueryClient,
	request: WorkInteraction,
	p: {
		responder: { type: WorkInteractionTargetType; id: string };
		metadata?: Record<string, JsonValue>;
		resolvesRequest: boolean;
	},
): Promise<boolean> {
	const effect = p.metadata?.decisionEffect;
	const effectReceipt =
		effect && typeof effect === "object" && !Array.isArray(effect)
			? effect
			: null;
	const claimedEffect =
		typeof effectReceipt?.kind === "string" &&
		["succeeded", "failed"].includes(String(effectReceipt.status)) &&
		(await hasStartedDecisionEffect(
			db,
			request,
			p.responder,
			effectReceipt.kind,
		));
	const resolvesOrStartsEffect =
		p.resolvesRequest || effectReceipt?.status === "started";
	if (
		resolvesOrStartsEffect &&
		!claimedEffect &&
		!(await decisionSourcesCurrent(db, request.orgId, request, {
			reviewedThrough:
				typeof p.metadata?.reviewedChangesThrough === "string"
					? p.metadata.reviewedChangesThrough
					: undefined,
		}))
	)
		throw new WorkControlError("CONFLICT", DECISION_SOURCE_CHANGED);
	return resolvesOrStartsEffect;
}
