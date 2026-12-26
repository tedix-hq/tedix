import { SKILL_TOOL_CALL_KIND } from "@tedix/api-contract/schemas/mcp-governance";
import {
	readPinnedCapabilityManifest,
	type CapabilityManifest,
} from "@tedix/api-contract/utils/skill-manifest";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { callSkillRuntime } from "../../services/skill-runtime-client";
import type { BaseContext } from "../orpc";

export const ACTIVE_SKILL_STATES = new Set([
	"active",
	"proven",
	"crystallized",
]);

export async function canBindDeclaredTool(
	context: BaseContext,
	organizationId: string,
	input: {
		skillId: string;
		namespace: string;
		method: string;
		appSlug: string;
	},
	manifest: CapabilityManifest | null,
) {
	if (
		manifest?.expectedAnnotations.destructive !== true ||
		manifest.expectedAnnotations.readOnly === true ||
		!manifest.mcp[input.namespace]?.includes(input.method) ||
		!Object.hasOwn(manifest.mcp, input.namespace)
	)
		return false;
	const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(context.db, {
		organizationId,
		skillId: input.skillId,
		namespaces: [input.namespace],
	});
	return (
		Object.hasOwn(namespaceToSlug, input.namespace) &&
		namespaceToSlug[input.namespace] === input.appSlug
	);
}

/**
 * The live run behind a gateway call, or null when it may not make that call:
 * another execution, a certification run, an inactive skill, or a destructive
 * tool its pinned manifest does not declare.
 */
export async function readLiveSkillToolRun(
	context: BaseContext,
	input: {
		organizationId: string;
		runId: string;
		executionEpoch: number;
		skillId: string;
		tediId: string;
		namespace: string;
		method: string;
		appSlug: string;
	},
) {
	const [run, skill] = await Promise.all([
		getSkillRun(
			context.db,
			input.runId,
			input.organizationId,
			context.env.ENVIRONMENT,
		),
		getSkillEntry(context.db, input.skillId, input.organizationId),
	]);
	if (
		!run ||
		run.skillId !== input.skillId ||
		run.tediId !== input.tediId ||
		run.executionEpoch !== input.executionEpoch ||
		run.workflowRetiredAt ||
		run.restartRequestedAt ||
		run.certification ||
		// A run stays "queued" until a status read or the sweep reconciles it,
		// while its steps are already calling tools.
		(run.status !== "queued" && run.status !== "running") ||
		!skill ||
		!ACTIVE_SKILL_STATES.has(skill.lifecycleState ?? "") ||
		!(await canBindDeclaredTool(
			context,
			input.organizationId,
			input,
			readPinnedCapabilityManifest(run.capabilityManifest),
		))
	)
		return null;
	return { run, skill };
}

export function isSkillToolCallApproval(
	payload: Record<string, unknown>,
): boolean {
	return payload.kind === SKILL_TOOL_CALL_KIND;
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

export const SKILL_RUN_ENDED =
	"This skill run is no longer waiting, so approving would run nothing. Reject the request to clear it.";

/** Whether approving this request can still lead to the call it shows. */
export async function skillToolRunWaits(
	context: BaseContext,
	approval: TediApprovalRequest,
): Promise<boolean> {
	const { payload } = approval;
	const live = await readLiveSkillToolRun(context, {
		organizationId: approval.orgId,
		runId: text(payload.runId),
		executionEpoch: Number(payload.executionEpoch),
		skillId: text(payload.skillId),
		tediId: text(payload.tediId),
		namespace: text(payload.namespace),
		method: text(payload.method),
		appSlug: text(payload.appSlug),
	});
	return live !== null;
}

/**
 * Wake the parked run after a decision. The event carries no authority: the
 * run asks the gateway again, which reads the stored decision. A lost event
 * only delays the run until its next own check.
 */
export async function wakeSkillToolRun(
	context: BaseContext,
	approval: TediApprovalRequest,
): Promise<void> {
	// A policy that needs several votes leaves the request pending.
	if (approval.status === "pending") return;
	const { payload } = approval;
	for (let attempt = 1; attempt <= 2; attempt++) {
		try {
			await callSkillRuntime(context, "/event", {
				runId: payload.runId,
				expectedExecutionEpoch: payload.executionEpoch,
				type: `tool_approval_${approval.id.replaceAll("-", "")}`,
				payload: { approvalRequestId: approval.id, status: approval.status },
			});
			return;
		} catch (error) {
			if (attempt === 2)
				console.error("Could not wake the skill run after its approval", {
					approvalRequestId: approval.id,
					exception: safeExceptionTopology(error),
				});
		}
	}
}
