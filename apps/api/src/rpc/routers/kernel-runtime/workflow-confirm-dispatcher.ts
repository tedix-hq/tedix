import { createRouterClient } from "@orpc/server";
import { getSkillEntryBySlug } from "@tedix/db/queries/cognitive/skill-lookups";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import type { BaseContext } from "../../orpc";
import { skillsContractRouter } from "../cognitive";
import type { WorkflowConfirmDispatcher } from "../kernel/workflow-confirm";
import { buildInternalServiceBindingContext } from "../kernel/internal-service-binding-context";
import { resolveKernelFallbackTediId } from "../kernel/write-approval-ids";

export function buildWorkflowConfirmDispatcher(
	context: BaseContext,
): WorkflowConfirmDispatcher | undefined {
	const skillRuntime = (
		context.env as {
			SKILL_RUNTIME?: unknown;
		}
	).SKILL_RUNTIME;
	if (!skillRuntime) return undefined;
	return async (input) => {
		try {
			const internalContext = buildInternalServiceBindingContext(
				context,
				input.organizationId,
			);
			const client = createRouterClient(skillsContractRouter, {
				context: internalContext,
			});
			// Look up the skill by slug. Tedi-owned skills keep their declared
			// executor; org-owned baseline skills use the stable Home fallback below.
			// A missing skill is a normal failed reply, never a turn crash.
			const skill = await getSkillEntryBySlug(
				context.db,
				input.organizationId,
				input.workflowSlug,
			);
			if (!skill) {
				return {
					workflowRunId: "",
					status: "failed",
					error: `skill '${input.workflowSlug}' not found`,
				};
			}
			// A tedi-owned skill keeps its declared executor. An org-owned baseline
			// skill is deliberately runnable from Home too; select the same stable
			// org tedi fallback used for other Home-originated actions rather than
			// advertising a workflow that the confirm path can never start.
			const executorTediId =
				skill.tediId ??
				(await resolveKernelFallbackTediId(context, input.organizationId));
			if (!executorTediId) {
				return {
					workflowRunId: "",
					status: "failed",
					error: `skill '${input.workflowSlug}' has no eligible executor tedi`,
				};
			}
			const result = await client.runWorkflow({
				slug: input.workflowSlug,
				tediId: executorTediId,
				params: {
					source: "kernelRuntime.workflowConfirm",
					homeRunId: input.homeRunId,
					homeConversationId: input.conversationId,
				},
			});
			return {
				workflowRunId: result.runId,
				workflowTediId: executorTediId,
				status: "dispatched",
			};
		} catch (error) {
			console.warn({
				component: "kernel.workflow_confirm_dispatcher",
				event: "workflow_confirm_dispatch_failed",
				error: safeExceptionTopology(error),
			});
			return {
				workflowRunId: "",
				status: "failed",
				error: "Workflow could not be started; try again",
			};
		}
	};
}
