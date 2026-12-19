import { TaskContractTermsSchema } from "@tedix/api-contract/schemas/task-contract-terms";
import { WorkInteractionInboxCursorSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { resolveAgentContext } from "./agent-context";
import { parseObjectArgument } from "./option-values";
import type { WorkContext } from "./work";
import { isUuid } from "./work-identity";
import { boardCall } from "./work-native";
import { nativeBootstrap } from "./work-native-catalog";
import { fail, ok } from "./work-output";

/** Explicit safe-point read; retrieval never acknowledges a guardian request. */
export async function workCheckpoint(
	ctx: WorkContext,
	id: string,
	text: string,
): Promise<number> {
	if (id || text || ctx.work.as || ctx.work.input || ctx.work.project)
		throw new Error(
			"work checkpoint uses the current chat selection; no id, --as, --input or --project override",
		);
	const binding = (ctx.resolveContext ?? (() => resolveAgentContext()))();
	if (
		binding.status !== "bound" ||
		!binding.workItemId ||
		!binding.contextSessionId ||
		binding.contextSource !== "chat"
	)
		throw new Error(
			'work checkpoint needs Work selected for this chat, and none is. Find the item with `tedix work find "<title terms>"` (add --project <id> from `tedix setup agents context show`), then select it with `tedix setup agents context select <id>`.',
		);
	if (
		binding.workspace !== ctx.workspace ||
		!ctx.mcpUrl ||
		binding.mcpUrl !== ctx.mcpUrl
	)
		throw new Error(
			"work checkpoint cannot correlate the effective gateway and organization with this chat; use its connected profile",
		);
	const bootstrap = await nativeBootstrap(ctx);
	const runtime = bootstrap.nativeContext!;
	const itemCall = await boardCall(ctx, "work.get_work_item_checkpoint", {
		id: binding.workItemId,
	});
	if (itemCall.error) return fail(ctx, itemCall.error, itemCall.error.message);
	const item = isRecord(itemCall.value) ? itemCall.value : undefined;
	if (
		!item ||
		item.id !== binding.workItemId ||
		item.projectId !== binding.projectId ||
		item.orgId !== runtime.organizationId
	)
		throw new Error(
			"work checkpoint selected Work identity, project or organization mismatch",
		);
	const input = { workItemId: binding.workItemId, states: ["open"], limit: 5 };
	const inboxCall = await boardCall(
		ctx,
		"work.list_work_interaction_cli_rows",
		input,
	);
	if (inboxCall.error)
		return fail(ctx, inboxCall.error, inboxCall.error.message);
	const page = inboxCall.value;
	if (
		!isRecord(page) ||
		!Array.isArray(page.data) ||
		page.data.length > 5 ||
		typeof page.observedAt !== "string" ||
		typeof page.hasMore !== "boolean" ||
		!WorkInteractionInboxCursorSchema.nullable().safeParse(page.nextCursor)
			.success
	)
		throw new Error(
			"Malformed checkpoint inbox page; no current decisions were established",
		);
	const requests: Record<string, unknown>[] = [];
	for (const row of page.data) {
		if (!isRecord(row) || !isRecord(row.request))
			throw new Error("Malformed checkpoint interaction");
		const request = row.request;
		if (request.workItemId !== item.id || request.orgId !== item.orgId)
			throw new Error(
				"Checkpoint interaction belongs to another Work or organization",
			);
		if (row.canRespond !== true || row.effectiveState !== "open") continue;
		if (
			typeof request.id !== "string" ||
			!isUuid(request.id) ||
			!Number.isInteger(request.version) ||
			Number(request.version) < 1 ||
			typeof request.prompt !== "string" ||
			typeof request.subject !== "string"
		)
			throw new Error("Malformed actionable checkpoint interaction");
		requests.push({
			id: request.id,
			version: request.version,
			kind: request.kind,
			subject: request.subject.slice(0, 300),
			prompt: request.prompt.slice(0, 800),
			promptComplete:
				request.promptComplete === true && request.prompt.length <= 800,
			requestedFromType: request.requestedFromType,
			requestedFromId: request.requestedFromId,
			requestedAt: request.requestedAt,
		});
	}
	const value = {
		workItem: {
			id: item.id,
			projectId: item.projectId,
			organizationId: item.orgId,
			disposition: item.disposition,
		},
		chatId: binding.contextSessionId,
		observedAt: page.observedAt,
		requests,
		nextCursor: page.nextCursor,
		hasMore: page.hasMore,
		receipt: "retrieved",
		guidance:
			"Retrieval is not acknowledgment or action. Read truncated requests with work interaction-get <id>. Explicitly acknowledge with work interaction-respond <id> --input containing expectedRequestVersion, the responseKind its kind takes (question: answer, input: input_provided, handoff: handoff_accepted or handoff_declined, coordination: coordination_update), body and resolvesRequest=false; record acted/deferred separately with evidence. No execution authority changed.",
	};
	return ok(ctx, value, () => console.log(JSON.stringify(value, null, 2)));
}

export function workTaskContract(raw: string | undefined) {
	if (!raw) return {};
	const parsed = TaskContractTermsSchema.safeParse(
		parseObjectArgument(raw, "--task-contract"),
	);
	if (!parsed.success)
		throw new Error(
			"--task-contract requires complete task contract terms (version 2)",
		);
	return { taskContract: parsed.data };
}
