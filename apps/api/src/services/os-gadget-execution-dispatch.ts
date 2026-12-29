import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { OsDerivedAccessEnvelope } from "@tedix/api-contract/schemas/os-collaboration";
import type { OsGadgetContextEnvelope } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { SkillRunStatus } from "@tedix/api-contract/schemas/skill-run-schemas";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import type { DbClient } from "@tedix/db/client";
import type { TediApprovalRequest } from "@tedix/db/schema/approvals";
import type { GadgetSkillExecutable } from "./os-gadget-execution-preflight";
import { callSkillRuntime } from "./skill-runtime-client";

export interface GadgetDispatchContext {
	db: DbClient;
	env: CloudflareEnv;
	authType?: string;
	user?: { sub?: string };
	gatewayEndUserId?: string;
	externalAgentPrincipalId?: string;
	tediId?: string;
}

interface SkillRuntimeRunResponse {
	runId: string;
	workflowInstanceId: string;
	status?: Exclude<SkillRunStatus, "skipped">;
	executionEpoch?: number;
}

function gadgetRunParams(
	input: JsonValue | null | undefined,
): Record<string, unknown> {
	if (input === null || input === undefined) return {};
	if (typeof input === "object" && !Array.isArray(input)) {
		return input as Record<string, unknown>;
	}
	return { input };
}

function dispatchActor(
	context: GadgetDispatchContext,
	approval?: TediApprovalRequest,
): string {
	const resolvedBy = approval?.resolvedBy;
	if (resolvedBy === "policy") return "policy:policy";
	if (resolvedBy) {
		if (/^[a-z][a-z0-9_-]*:.+/i.test(resolvedBy)) return resolvedBy;
		return `user:${resolvedBy}`;
	}
	if (context.authType === "user" && context.user?.sub) {
		return `user:${context.user.sub}`;
	}
	if (context.gatewayEndUserId) return `user:${context.gatewayEndUserId}`;
	if (context.externalAgentPrincipalId) {
		return `agent:${context.externalAgentPrincipalId}`;
	}
	if (context.tediId) return `tedi:${context.tediId}`;
	return context.authType ?? "approval-workflow";
}

export async function dispatchGovernedGadgetExecution(
	context: GadgetDispatchContext,
	params: {
		executionId: string;
		orgId: string;
		tediId: string;
		workItemId: string | null;
		executable: GadgetSkillExecutable;
		input: JsonValue | null | undefined;
		idempotencyKey: string;
		approval?: TediApprovalRequest;
		contextEnvelope: OsGadgetContextEnvelope;
		resourceAccessEnvelope?: OsDerivedAccessEnvelope;
	},
): Promise<SkillRuntimeRunResponse> {
	const { skill, workflowSource, skillDoc } = params.executable;
	return callSkillRuntime<SkillRuntimeRunResponse>(context, "/run", {
		runId: params.executionId,
		createdBy: dispatchActor(context, params.approval),
		workItemId: params.workItemId ?? undefined,
		idempotencyKey: params.idempotencyKey,
		skillId: skill.id,
		skillSlug: skill.slug,
		skillRevision: skill.revision,
		orgId: params.orgId,
		tediId: params.tediId,
		params: {
			...gadgetRunParams(params.input),
			_tedixContext: params.contextEnvelope,
		},
		resourceAccessEnvelope: params.resourceAccessEnvelope,
		workflowSource,
		skillDoc,
		capabilityManifest: parseCapabilityManifest(skillDoc),
	});
}

export function dispatchedReceiptStatus(
	status: SkillRuntimeRunResponse["status"],
): Exclude<SkillRunStatus, "skipped"> {
	return status ?? "queued";
}
