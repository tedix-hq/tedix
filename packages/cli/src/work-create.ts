import { WorkItemRiskLevelSchema } from "@tedix/api-contract/schemas/work-item-fields";
import { WorkItemReviewPolicySchema } from "@tedix/api-contract/schemas/work-item-verification";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { dim, green } from "./format-colors";
import type { WorkContext } from "./work";
import {
	assertCreateSelectors,
	workOwnerArgs,
	workParentArgs,
} from "./work-create-args";
import { workTaskContract } from "./work-checkpoint";
import { expiresToIso } from "./work-date";
import { dispositionPaint, truncate } from "./work-format";
import {
	isUuid,
	mutationCallable,
	parseFlagChoice,
	withSession,
	workExecutorArg,
	workExecutorReferenceArg,
} from "./work-identity";
import { boardCall } from "./work-native";
import { fail, ok } from "./work-output";

const CREATE_PRIORITIES = new Set(["urgent", "high", "normal", "low"]);

/**
 * `create` — guided Work Item creation that surfaces the board's purpose gate
 * ergonomically: purpose comes from a project, an explicit objective, or a
 * time-bounded operational exception. The board resolves inherited purpose.
 */
export async function workCreate(
	ctx: WorkContext,
	title: string,
): Promise<number> {
	const t = title.trim();
	if (!t) throw new Error('work create requires a "<title>"');
	const { as, desc, kind, priority, objective, workClass, expires, risk } =
		ctx.work;
	if (expires !== undefined && !workClass)
		throw new Error("--expires requires --class");
	const create = mutationCallable(as, "work.create_work_items");
	const riskLevel =
		risk === undefined
			? undefined
			: parseFlagChoice("--risk", WorkItemRiskLevelSchema, risk);
	const caseId = ctx.work.epic?.trim();
	if (caseId !== undefined && !isUuid(caseId))
		throw new Error("--epic requires the canonical epic UUID");
	const executor = workExecutorArg(ctx.work.executor);
	const namedExecutor = executor !== undefined && executor !== "any-local";
	if (ctx.work.onlyExecutor && !namedExecutor)
		throw new Error(
			"--only-executor requires --executor with a named tool, such as claude-code",
		);
	const parentArgs = await workParentArgs(ctx);
	if (caseId) {
		const epic = await boardCall(ctx, "work.get_work_case", {
			caseId,
			itemLimit: 1,
		});
		if (epic.error)
			return fail(
				ctx,
				epic.error,
				`Could not read epic ${caseId}: ${epic.error.message}`,
			);
		const record = isRecord(epic.value) ? epic.value.workCase : undefined;
		if (!isRecord(record) || record.id !== caseId)
			throw new Error(`--epic returned an invalid epic record for ${caseId}`);
		if (
			!ctx.work.parent &&
			!parentArgs.projectId &&
			typeof record.projectId === "string"
		)
			parentArgs.projectId = record.projectId;
	}

	// The purpose gate, enforced client-side first.
	if (!objective && !workClass && !parentArgs.projectId && !ctx.work.parent) {
		throw new Error(
			"work create requires a purpose: pass --objective <objectiveId> for objective work, " +
				"or --class maintenance|incident|hygiene --expires <duration|iso> for a time-bounded " +
				"operational exception (e.g. --class hygiene --expires 72h). The board rejects purposeless items.",
		);
	}
	assertCreateSelectors({ objective, workClass, kind });
	let purposeExceptionExpiresAt: string | undefined;
	if (workClass) {
		if (!expires?.trim()) {
			throw new Error(
				`--class ${workClass} requires --expires <duration|iso> (e.g. 72h, 7d) — operational exceptions are time-bounded`,
			);
		}
		purposeExceptionExpiresAt = expiresToIso(expires);
	}
	if (priority && !CREATE_PRIORITIES.has(priority)) {
		throw new Error(
			`--priority must be one of low|normal|high|urgent, got "${priority}"`,
		);
	}

	const owner = workOwnerArgs(ctx.work.owner);

	const args: Record<string, unknown> = {
		title: t,
		...workTaskContract(ctx.work.taskContract),
		...(executor
			? { executorReference: workExecutorReferenceArg(executor) }
			: {}),
		...(ctx.work.onlyExecutor ? { metadata: { onlyExecutor: true } } : {}),
		...(ctx.work.model?.trim() ? { executorModel: ctx.work.model.trim() } : {}),
		...(desc?.trim() ? { description: desc.trim() } : {}),
		...owner,
		...(kind ? { workKind: kind } : {}),
		...(riskLevel === undefined ? {} : { riskLevel }),
		...(ctx.work.reviewPolicy === undefined
			? {}
			: {
					reviewPolicy: parseFlagChoice(
						"--review-policy",
						WorkItemReviewPolicySchema,
						ctx.work.reviewPolicy,
					),
				}),
		...(ctx.work.approvalReviewer === undefined
			? {}
			: { approvalReviewerId: ctx.work.approvalReviewer }),
		...(priority ? { priority } : {}),
		...(objective ? { objectiveId: objective.trim() } : {}),
		...(workClass ? { workClass, purposeExceptionExpiresAt } : {}),
		...parentArgs,
	};
	const call = await boardCall(ctx, create, withSession(ctx, args));
	if (call.error) {
		return fail(
			ctx,
			call.error,
			`Could not create work item: ${call.error.message}`,
		);
	}
	// The platform tool returns the row; a namespaced variant may wrap it.
	const item = isRecord(call.value)
		? isRecord(call.value.workItem)
			? call.value.workItem
			: call.value
		: {};
	const id = typeof item.id === "string" ? item.id : "";
	if (caseId) {
		if (!isUuid(id))
			throw new Error(
				`Create returned no Work Item UUID. Check Work before retrying attachment to epic ${caseId}.`,
			);
		const attachment = await boardCall(ctx, "work.attach_work_case_item", {
			caseId,
			workItemId: id,
		});
		if (attachment.error) {
			const message = `Created Work Item ${id}. Could not confirm attachment to epic ${caseId}: ${attachment.error.message}. Check the epic, then use \`tedix work epic-attach ${caseId} --input '${JSON.stringify({ workItemId: id })}'\` if needed.`;
			return fail(
				{ ...ctx, errorWorkItemId: id },
				{ ...attachment.error, message },
				message,
			);
		}
	}
	return ok(ctx, call.value, () => {
		if (!objective && workClass && item.objectiveId) {
			console.log(
				`Inherited objective ${item.objectiveId} from project ${parentArgs.projectId}; --class and --expires were ignored.`,
			);
		}
		console.log(
			`${green("Created", ctx.color)} ${id || "(id unavailable)"}  ${dispositionPaint(
				String(item.disposition ?? "proposed"),
				ctx.color,
			)}  ${truncate(t, 60)}`,
		);
		if (caseId) console.log(`  Attached to epic ${caseId}.`);
		if (
			namedExecutor &&
			isRecord(item.metadata) &&
			item.metadata.onlyExecutor !== true
		)
			console.log(
				dim(
					`  Runners may move this from ${executor} to another tool. Use --only-executor when creating to prevent that.`,
					ctx.color,
				),
			);
		if (id) {
			console.log(
				dim(
					`  accept it, then start: tedix work accept ${id} --done-when "<what done looks like>"`,
					ctx.color,
				),
			);
		}
	});
}
