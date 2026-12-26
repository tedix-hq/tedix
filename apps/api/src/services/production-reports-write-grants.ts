/**
 * A report that writes production data needs more than an admitted Attempt:
 * the installation's private overlay names, per report, the approval request
 * that allows it and the one executor that may run it. Anything missing or
 * unreadable refuses the write.
 */
import type { ProductionReportId } from "@tedix/api-contract/schemas/production-reports";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import { getWorkInteraction } from "@tedix/db/queries/work-items/interaction-reads";
import * as z from "zod";
import type { BaseContext } from "../rpc/context";

const WriteGrantsSchema = z.record(
	z.string(),
	z.strictObject({
		approvalRequestId: z.uuid(),
		executorId: z.string().min(1),
		leases: z
			.strictObject({
				count: z.int().positive().max(2000),
				source: z.string().regex(/^[0-9a-f]{64}$/),
				destination: z.string().regex(/^[0-9a-f]{64}$/),
			})
			.optional(),
		stores: z
			.union([
				z.strictObject({
					intents: z.int().nonnegative(),
					subscriptions: z.int().nonnegative(),
				}),
				z.strictObject({
					maxIntents: z.int().positive(),
					subscriptions: z.int().nonnegative(),
				}),
				z.strictObject({
					maxIntents: z.int().positive(),
					maxSubscriptions: z.int().nonnegative(),
					fixedList: z.literal(true).optional(),
				}),
			])
			.optional(),
		migration: z
			.strictObject({
				retired: z.int().nonnegative(),
				unmatched: z.int().nonnegative(),
				older: z.int().positive(),
				entries: z.int().nonnegative(),
			})
			.optional(),
		inspection: z
			.strictObject({
				retired: z.int().nonnegative(),
				unmatched: z.int().nonnegative(),
			})
			.optional(),
	}),
);

/** The grant for one report, or null when none is configured. */
export function productionWriteGrant(
	id: ProductionReportId,
	env: BaseContext["env"],
) {
	const raw = (env as { PRODUCTION_WRITE_REPORT_GRANTS?: string })
		.PRODUCTION_WRITE_REPORT_GRANTS;
	if (!raw) return null;
	try {
		return WriteGrantsSchema.safeParse(JSON.parse(raw)).data?.[id] ?? null;
	} catch {
		return null;
	}
}

/** Why this executor may not run the writing report, or null when it may. */
export async function productionWriteRefusal(input: {
	id: ProductionReportId;
	context: BaseContext;
	organizationId: string;
	executorId: string;
	workItemId: string;
}): Promise<string | null> {
	const grant = productionWriteGrant(input.id, input.context.env);
	if (!grant || grant.executorId !== input.executorId)
		return "This report writes production data and runs only for the executor named in its write grant (PRODUCTION_WRITE_REPORT_GRANTS).";
	const scope = {
		orgId: input.organizationId,
		interactionId: grant.approvalRequestId,
	};
	const request = await getWorkInteraction(input.context.db, scope);
	if (
		input.id === "inspect_signin_wallet_stores" &&
		request?.workItemId !== input.workItemId
	)
		return "Store inspection requires approval on this Work Item.";
	if (
		(input.id === "migrate_inline_leases" ||
			input.id === "backup_inline_leases") &&
		request?.workItemId !== input.workItemId
	)
		return "Lease reports require approval on the Work Item running the report.";
	const approved =
		request?.status === "resolved" &&
		(await listWorkInteractionResponses(input.context.db, scope)).some(
			(response) =>
				response.resolvesRequest &&
				response.resolutionFence === request.resolutionFence &&
				response.responderType === "user" &&
				response.metadata.decisionChoice === "approve",
		);
	return approved
		? null
		: "This report's write grant requires an explicit approval from the person who resolved the named request.";
}
