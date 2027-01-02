import { booleanValue, jsonParameter, jsonRead } from "../../core-store/pg-sql";
import { workItems } from "../../schema-pg/tables/work";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkInteraction,
	WorkInteractionResponseKind,
} from "../../schema/work-interactions";
import { systemComment } from "./publish-review";

/** Holds that end with the answer to their request. A dependency's hold ends with that Work. */
const ANSWERABLE_BLOCKS = ["capability", "approval", "done"];

/** Starts the hold's detail once its request is refused. */
export const RUN_REQUEST_REFUSED = "The request for help was refused:";

export interface RunBlockAnswer {
	id: string;
	orgId: string;
	responseKind: WorkInteractionResponseKind;
	resolvesRequest: boolean;
	body: string;
	now: string;
}

function answersRunBlock(
	request: Pick<WorkInteraction, "kind" | "workItemId" | "metadata">,
	answer: RunBlockAnswer,
): request is typeof request & { workItemId: string } {
	return (
		answer.resolvesRequest &&
		request.kind === "handoff" &&
		!!request.workItemId &&
		request.metadata.source === "work-run-block"
	);
}

/** An accepted request lets the Work run again; "stop" accepts nothing. */
export function acceptsRunBlock(
	request: Pick<WorkInteraction, "kind" | "workItemId" | "metadata">,
	answer: RunBlockAnswer,
) {
	return (
		answersRunBlock(request, answer) &&
		answer.responseKind === "handoff_accepted" &&
		answer.body.trim().toLowerCase() !== "stop"
	);
}

/**
 * The answer to a run's request for help, in the write that saves it. An
 * acceptance ends exactly the hold this request caused: on 26 Dec 2026 five
 * accepted requests left their Work on hold. The block stays as `answered`, so
 * a repeat of the same gap asks again. A refusal keeps the hold and says on the
 * Work what happens next. Start dates are never touched.
 */
export function runBlockAnswerStatements(
	db: DbQueryClient,
	request: Pick<WorkInteraction, "id" | "kind" | "workItemId" | "metadata">,
	answer: RunBlockAnswer,
) {
	if (!answersRunBlock(request, answer)) return [];
	const { orgId } = answer;
	const { workItemId } = request;
	const block = (name: string, kind: "text" | "number" = "text") =>
		jsonRead(workItems.metadata, ["runBlock", name], kind);
	// One question shared by several tasks answers for every one still on it.
	const shared = request.metadata.shared === true;
	const onRequest = and(
		eq(workItems.orgId, orgId),
		shared ? undefined : eq(workItems.id, workItemId),
		eq(block("interactionId"), request.id),
	);
	const holds = and(
		eq(workItems.disposition, "accepted"),
		eq(block("interactionId"), request.id),
		eq(block("version", "number"), workItems.version),
		// A refusal also marks the shared question's Checks, which hold as
		// "person" and are released by an accepting reply without a write here.
		// bound-params: at most the four block kinds named above
		inArray(
			block("kind"),
			shared && !acceptsRunBlock(request, answer)
				? [...ANSWERABLE_BLOCKS, "person"]
				: ANSWERABLE_BLOCKS,
		),
		sql`EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${orgId} AND r.id=${answer.id} AND r.resolves_request=${booleanValue(true)})`,
	)!;
	const change = (fields: ReturnType<typeof sql>) =>
		db
			.update(workItems)
			.set({
				metadata: sql`jsonb_set(${workItems.metadata}, '{runBlock}', ${workItems.metadata} -> 'runBlock' || ${fields})`,
			})
			.where(and(onRequest, holds));
	if (acceptsRunBlock(request, answer))
		return [
			change(
				sql`jsonb_build_object('kind', 'answered', 'answeredKind', ${block("kind")}, 'answeredAt', ${answer.now}::text)`,
			),
		];
	const refused = `${RUN_REQUEST_REFUSED} ${answer.body.trim().slice(0, 1000)}`;
	return [
		systemComment(db, {
			id: `${request.id}:refused`,
			item: { orgId, id: workItemId },
			at: answer.now,
			after: and(eq(workItems.id, workItemId), holds)!,
			body: `${refused}\n\nThis Work stays on hold and no run starts. To let a run try again, change the Work, for example its brief or who runs it. To end it, cancel the Work.`,
		}),
		change(
			jsonParameter({
				detail: `${refused}\nThis Work stays on hold until someone changes or cancels it.`,
			}),
		),
	];
}
