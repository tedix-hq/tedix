/// <reference path="../../worker-configuration.d.ts" />

import { RATIONALE_OUTCOME_STATUSES } from "@tedix/api-contract/constants/enums";
import type { DbClient } from "@tedix/db/client";
import {
	DECISION_FIELDS_NOT_IN_GRAPH,
	DECISION_RECOVERY_SOURCE,
	insertRecoveredDecisions,
	readDecisionRecoveryState,
	type RecoveredDecision,
} from "@tedix/db/queries/graph-projection/fact-recovery";
import * as z from "zod";
import type { GraphRecordCopy } from "../integrations/graph-record-reads";
import { createError, ErrorCodes } from "../rpc/orpc";
import { readGraphRecordCopy, saveGraphRecords } from "./graph-record-copy";

const optionalText = z
	.string()
	.nullish()
	.transform((value) => value ?? null);

/** Every property the graph update writes on a decision. */
const DecisionPropertiesSchema = z.object({
	id: z.string().min(1),
	tediId: z.string().min(1),
	action: z.string().min(1),
	rationale: z.string(),
	category: z.string().min(1),
	confidence: z.number(),
	outcomeStatus: z.enum(RATIONALE_OUTCOME_STATUSES),
	objectiveId: optionalText,
	approvalRequestId: optionalText,
	createdAt: z.string().min(1),
	completedAt: optionalText,
}) satisfies z.ZodType<Omit<RecoveredDecision, "evidence">>;

type Scope = {
	env: CloudflareEnv;
	organizationId: string;
	decisionIds: string[];
};

/** Copy the named decisions out of the graph. Changes no database. */
export const saveGraphDecisions = ({
	env,
	organizationId,
	decisionIds,
}: Scope) =>
	saveGraphRecords({
		env,
		organizationId,
		kind: "decision",
		ids: decisionIds,
		properties: Object.keys(DecisionPropertiesSchema.shape),
	});

type Refusal = {
	id: string;
	reason:
		| "not_in_saved_copy"
		| "id_in_use"
		| "value_not_accepted"
		| "tedi_missing"
		| "link_mismatch";
	detail: string | null;
};

/**
 * The next graph update deletes these links and builds them again from the
 * saved values. A link it cannot build the same way would be lost, so the
 * decision is refused. The link to the previous decision is worked out from the
 * graph itself, and other links are left alone.
 */
function rebuiltAs(
	decision: z.infer<typeof DecisionPropertiesSchema>,
): Record<
	string,
	| ((other: GraphRecordCopy["relationships"][number]["other"]) => boolean)
	| undefined
> {
	return {
		DECIDED_BY: (other) => other.id === decision.tediId,
		COMPLETED_AS: (other) => other.id === `${decision.id}:outcome`,
		SERVES_OBJECTIVE: (other) => other.id === decision.objectiveId,
		GATED_BY: (other) => other.id === decision.approvalRequestId,
		INFORMED_BY: (other) => other.labels.includes("Fact") && !!other.id,
		USED: () => false,
		IGNORED: () => false,
	};
}

function readSavedDecision(copy: GraphRecordCopy): RecoveredDecision | Refusal {
	const parsed = DecisionPropertiesSchema.safeParse(copy.properties);
	if (!parsed.success || parsed.data.id !== copy.id)
		return {
			id: copy.id,
			reason: "value_not_accepted",
			detail: String(parsed.error?.issues[0]?.path[0] ?? "id"),
		};
	const rebuilt = rebuiltAs(parsed.data);
	const factIds: string[] = [];
	for (const link of copy.relationships) {
		if (link.direction !== "outgoing") continue;
		if (rebuilt[link.type]?.(link.other) === false)
			return { id: copy.id, reason: "link_mismatch", detail: link.type };
		if (link.type === "INFORMED_BY") factIds.push(link.other.id!);
	}
	return {
		...parsed.data,
		evidence: {
			factIds: factIds.sort(),
			source: DECISION_RECOVERY_SOURCE,
		},
	};
}

/** Decide what a restore inserts and what it refuses, against the database now. */
async function planRestore(
	db: DbClient,
	organizationId: string,
	ids: string[],
	copies: GraphRecordCopy[],
) {
	const copyById = new Map(copies.map((copy) => [copy.id, copy]));
	const saved = new Map(
		ids.flatMap((id) => {
			const copy = copyById.get(id);
			return copy ? [[id, readSavedDecision(copy)] as const] : [];
		}),
	);
	const state = await readDecisionRecoveryState(db, {
		organizationId,
		decisionIds: ids,
		tediIds: [...saved.values()].flatMap((decision) =>
			"reason" in decision ? [] : decision.tediId,
		),
	});

	const decisions: RecoveredDecision[] = [];
	const alreadyPresent: string[] = [];
	const refused: Refusal[] = [];
	for (const id of ids) {
		const decision = saved.get(id);
		const refuse = (reason: Refusal["reason"], detail: string | null = null) =>
			refused.push({ id, reason, detail });
		if (!decision) refuse("not_in_saved_copy");
		else if (state.decisions.get(id) === true) alreadyPresent.push(id);
		else if (state.decisions.get(id) === false) refuse("id_in_use");
		else if ("reason" in decision) refused.push(decision);
		else if (!state.tediIds.has(decision.tediId))
			refuse("tedi_missing", decision.tediId);
		else decisions.push(decision);
	}
	return { decisions, alreadyPresent, refused, total: state.total };
}

/** Put saved decisions back, or with `write: false` say what that would do. */
export async function restoreGraphDecisions(
	input: Scope & {
		db: DbClient;
		objectKey: string;
		sha256: string;
		write: boolean;
	},
) {
	const { db, env, organizationId, write } = input;
	const copies = await readGraphRecordCopy(env.R2_BUCKET, {
		...input,
		kind: "decision",
	});
	const plan = await planRestore(
		db,
		organizationId,
		[...new Set(input.decisionIds)],
		copies,
	);
	const inserted = plan.decisions.map((decision) => decision.id);
	const result = {
		written: write,
		decisions: { before: plan.total, after: plan.total + inserted.length },
		inserted,
		alreadyPresent: plan.alreadyPresent,
		refused: plan.refused,
		insertedLinks: [],
		alreadyPresentLinks: [],
		refusedLinks: [],
		notSaved: {
			...DECISION_FIELDS_NOT_IN_GRAPH,
			evidence: `the ids of the linked facts and source ${DECISION_RECOVERY_SOURCE}`,
		},
	};
	if (!write) return result;

	let done: Awaited<ReturnType<typeof insertRecoveredDecisions>>;
	try {
		done = await insertRecoveredDecisions(db, {
			organizationId,
			decisions: plan.decisions,
		});
	} catch {
		// The database error can quote the decision, so it goes no further.
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"The restore did not finish. It writes everything or nothing; run a preview to see which, then try again.",
		);
	}
	// An id inserted by someone else since the check was left alone.
	const late = inserted.filter((id) => !done.decisionIds.has(id));
	return {
		...result,
		decisions: { before: done.before, after: done.after },
		inserted: inserted.filter((id) => done.decisionIds.has(id)),
		alreadyPresent: [...result.alreadyPresent, ...late],
	};
}
