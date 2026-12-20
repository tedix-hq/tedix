import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import { parseToolPolicyMetadata } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type {
	WorkItemCapabilityBundle,
	WorkItemExecutionPreflight,
} from "@tedix/api-contract/schemas/work-execution";
import { resolveExecutionRequirement } from "@tedix/api-contract/utils/execution-requirement";
import type {
	PolicyPack,
	RuntimeProfile,
} from "@tedix/db/schema/control-plane";
import type { Tedi } from "@tedix/db/schema/tedis";
import type { AppTool } from "@tedix/db/schema/tools";
import type { TediCapabilityCard } from "../rpc/routers/kernel/tedi-capabilities";

type Decision = WorkItemExecutionPreflight["decisions"][number];

export function blockedResult(input: {
	workItemId: string;
	manifest: WorkItemExecutionPreflight["manifest"];
	decisions: Decision[];
	resolvedAt: string;
	blockingReasons: string[];
	status?: "not_configured" | "blocked";
}): WorkItemExecutionPreflight {
	return {
		workItemId: input.workItemId,
		status: input.status ?? (input.manifest ? "blocked" : "not_configured"),
		dispatchAllowed: false,
		manifest: input.manifest,
		targetTedi: null,
		runtimeProfile: null,
		policyPack: null,
		executionRequirement: input.manifest
			? resolveExecutionRequirement(input.manifest)
			: null,
		decisions: input.decisions,
		blockingReasons: input.blockingReasons,
		resolvedAt: input.resolvedAt,
	};
}

export function checkTediExecution({
	tedi,
	card,
	runtimeProfile,
	policyPack,
	requiresApproval,
	manifest,
	executionRequirement,
}: {
	tedi: Tedi;
	card: TediCapabilityCard | undefined;
	runtimeProfile: RuntimeProfile | null;
	policyPack: PolicyPack | null;
	requiresApproval: boolean;
	manifest: WorkItemCapabilityBundle;
	executionRequirement: ExecutionRequirement;
}): { decisions: Decision[]; blockingReasons: string[] } {
	const tediDispatchable = card !== undefined;
	const assignmentReason = tediDispatchable
		? manifest.targetTediId
			? "the capability bundle explicitly selects this tedi"
			: "the Work Item assignment selects this tedi"
		: `the selected tedi is not dispatchable in its current ${tedi.status}/${tedi.runtimeState} state`;
	const decisions: Decision[] = [
		{
			kind: "assignment",
			subject: tedi.slug,
			verdict: tediDispatchable ? "allowed" : "denied",
			reason: assignmentReason,
		},
	];
	const blockingReasons: string[] = tediDispatchable ? [] : [assignmentReason];

	if (runtimeProfile?.status !== "active") {
		const reason = runtimeProfile
			? `runtime profile ${runtimeProfile.slug} is ${runtimeProfile.status}`
			: tedi.runtimeProfileId
				? `runtime profile ${tedi.runtimeProfileId} is pinned on this tedi but no longer exists`
				: "no active published system-default runtime profile exists in this deployment";
		decisions.push({
			kind: "runtime_profile",
			subject: runtimeProfile?.slug ?? "runtime_profile",
			verdict: runtimeProfile ? "denied" : "missing",
			reason,
		});
		blockingReasons.push(reason);
	} else {
		decisions.push({
			kind: "runtime_profile",
			subject: runtimeProfile.slug,
			verdict: "allowed",
			reason: `active ${runtimeProfile.scope} runtime profile`,
		});
	}

	if (policyPack?.status !== "active") {
		const reason = policyPack
			? `policy pack ${policyPack.slug} is ${policyPack.status}`
			: tedi.policyPackId
				? `policy pack ${tedi.policyPackId} is pinned on this tedi but no longer exists`
				: "no active published system-default policy pack exists in this deployment";
		decisions.push({
			kind: "policy",
			subject: policyPack?.slug ?? "policy_pack",
			verdict: policyPack ? "denied" : "missing",
			reason,
		});
		blockingReasons.push(reason);
	} else {
		decisions.push({
			kind: "policy",
			subject: policyPack.slug,
			verdict: requiresApproval ? "approval_required" : "allowed",
			reason: requiresApproval
				? "the active policy requires human approval before autonomous dispatch"
				: "the active policy permits autonomous dispatch; call-time gates still apply",
		});
	}

	if (!executionRequirement.satisfiable) {
		blockingReasons.push(executionRequirement.reason);
	}
	const workstationAllowed = card?.embodied === true;
	if (executionRequirement.surface !== "native") {
		const reason = workstationAllowed
			? card?.hasWarmWorkstationLease
				? "a configured workstation is eligible and currently warm"
				: "a configured workstation is eligible and may be provisioned on demand"
			: "the selected tedi has neither a configured repository nor a warm workstation lease";
		decisions.push({
			kind: "workstation",
			subject: executionRequirement.surface,
			verdict: workstationAllowed ? "allowed" : "denied",
			reason,
		});
		if (!workstationAllowed) blockingReasons.push(reason);
	} else {
		decisions.push({
			kind: "workstation",
			subject: "workstation",
			verdict: "not_required",
			reason: "the capability bundle resolves to the native execution surface",
		});
	}
	if (manifest.requiredCapabilities.includes("browser_session")) {
		const reason = workstationAllowed
			? "the general workstation profile can provide a governed browser session"
			: "browser sessions require workstation eligibility";
		decisions.push({
			kind: "browser",
			subject: "browser_session",
			verdict: workstationAllowed ? "allowed" : "denied",
			reason,
		});
		if (!workstationAllowed) blockingReasons.push(reason);
	}

	return { decisions, blockingReasons };
}

export function checkTool(
	subject: string,
	tool: AppTool | undefined,
	requiresApproval: boolean,
): Decision {
	if (tool?.enabled !== true) {
		return {
			kind: "tool",
			subject,
			verdict: tool ? "denied" : "missing",
			reason: tool
				? `tool ${subject} is disabled`
				: `tool ${subject} is missing`,
		};
	}
	const policy = parseToolPolicyMetadata(tool.meta);
	const destructive = tool.annotations?.destructiveHint === true;
	const readOnly = tool.annotations?.readOnlyHint === true;
	const approvalRequired = destructive || (!readOnly && requiresApproval);
	return {
		kind: "tool",
		subject,
		verdict: approvalRequired ? "approval_required" : "allowed",
		reason: destructive
			? "destructive tool calls require call-time approval"
			: approvalRequired
				? "the tedi policy requires approval for this non-read-only tool"
				: policy?.risk
					? `enabled tool; declared policy risk is ${policy.risk}`
					: "enabled tool is available; call-time MCP policy remains authoritative",
	};
}
