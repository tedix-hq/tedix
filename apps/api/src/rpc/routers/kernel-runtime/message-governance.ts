import { inspectWorkstationDispatchAdmission } from "../kernel/workstation-dispatch-admission";
import { workstationDispatchIdentity } from "../kernel/workstation-dispatch-identity";
import { ErrorCodes, createError } from "../../orpc";
import { decideAutonomousAction } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { PLATFORM_DEFAULT_AUTONOMY } from "@tedix/api-contract/utils/kernel-write-approval";
import { declaredCloudPushRefusal } from "@tedix/api-contract/utils/cloud-push";
import { workDeclaresPush } from "../kernel/delegation-execution-requirement";
import { directDelegationRisk } from "./direct-delegation-risk";
import {
	authorizeVerifiedAgentBrief,
	recordAgentBriefAudit,
} from "./agent-brief-policy";
import {
	type ExecutionRequirement,
	ExecutionRequirementSchema,
} from "@tedix/api-contract/schemas/execution-requirement";
import type { HomePlan } from "@tedix/api-contract/schemas/kernel-runtime";
import { existingRunStartedCause } from "../kernel/kernel-event-rows";
import { homeDelegationReservedHighRiskActions } from "../kernel/delegation-approval-routing";
import { classifyWorkstationDispatch } from "../kernel/dispatch-policy";
import { stringFromPayload } from "../kernel/runtime-shared";
import {
	readOrgGovernancePolicy,
	readSessionWriteAllowlist,
} from "./governance-policy";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../../context";
import type {
	MessageScope,
	ParsedHomeMessageInput,
	PreparedHomeMessage,
} from "./message-input-checks";
import type { MessageTargetRouting } from "./message-target-routing";

export function readMessageGovernance(
	context: BaseContext,
	{ organizationId, conversationId, runId }: MessageScope,
	{ userMessageId }: MessageTargetRouting,
) {
	// Reads the turn needs before its first write, none depending on another
	// or on the claim below: governance policy (approval TTL, fan-out cap),
	// the session write allowlist, and the replay probe for this turn's
	// `run.started`. Started here so they overlap the claim, transcription
	// and planning; awaited once where they are consumed. The two policy
	// reads never reject; the replay probe's outcome is captured so a reject
	// surfaces at its original site (inside the persist try/catch) instead
	// of as an unhandled rejection while the claim settles.
	return Promise.all([
		readOrgGovernancePolicy(context, organizationId),
		readSessionWriteAllowlist(context, { organizationId, conversationId }),
		existingRunStartedCause(context, {
			organizationId,
			conversationId,
			runId,
			messageId: userMessageId,
		}).then(
			(value) => ({ ok: true as const, value }),
			(error: unknown) => ({ ok: false as const, error }),
		),
	]);
}

export async function applyMessageGovernance(
	context: BaseContext,
	input: ParsedHomeMessageInput,
	{ organizationId, runId, createdAt }: MessageScope,
	{
		delegateTarget,
		targetCapability,
		workstationAttach,
		pickedByPerson,
	}: MessageTargetRouting,
	{ metadata, turnContent }: PreparedHomeMessage,
	ingressReads: ReturnType<typeof readMessageGovernance>,
) {
	// A plan across several tedis is never built from the wording of the
	// message. Every Home message goes to Home's model as written.
	const homePlan = null as HomePlan | null;
	// Governance policy: read once per turn for the org (fail-soft — null
	// when no active policy pack exists). Used for approval TTL and fan-out
	// cap; defaults apply when absent.
	const [governancePolicy, sessionWriteAllowlist, priorCauseRead] =
		await ingressReads;
	// Kernel turns are persisted BEFORE the kernel runs and the kernel work
	// is registered with `context.waitUntil` (see `turnWork` below): a
	// caller that disconnects mid-kernel (e.g. an MCP client's inner
	// timeout) must not cancel the route decision or lose the turn.
	const kernelEligible = !input.delegateToTediId && !homePlan;
	const requestedDelegationWorkItemId = input.delegateToTediId
		? stringFromPayload(metadata.workItemId)
		: undefined;
	const requestedWorkItem = requestedDelegationWorkItemId
		? await getWorkItemById(
				context.db,
				requestedDelegationWorkItemId,
				organizationId,
			)
		: null;
	const requestedExecutionRequirement = ExecutionRequirementSchema.safeParse(
		requestedWorkItem?.metadata?.executionRequirement,
	);
	if (
		delegateTarget &&
		!(context.authType === "service-binding" && metadata.agentRunEnded === true)
	) {
		// Only a declaration on this request or its Work Item counts; the
		// wording of the message is never read for it.
		const pushRefusal = declaredCloudPushRefusal(
			metadata.repositoryPublication === "git_push" ||
				workDeclaresPush(requestedWorkItem)
				? { requiredCapabilities: ["git_push"] }
				: undefined,
			delegateTarget.repoConfig?.repoUrl,
		);
		if (pushRefusal) throw createError(ErrorCodes.FORBIDDEN, pushRefusal);
	}
	// A message a signed-in person types to a tedi they picked does not
	// require a delegation risk rating. Each tool call keeps its own approval
	// gates. A delegation named by another
	// caller (an agent, a job) is rated by its linked Work; without one,
	// standing consent up to medium risk lets it run, while human-reserved
	// actions and classes the organization asks for still stop here.
	// Without an explicit policy the platform default applies; an
	// organization that opted out has none, so the brief needs a person.
	const delegationAutonomy =
		governancePolicy?.autonomy ??
		(governancePolicy?.platformAutonomy === false
			? undefined
			: PLATFORM_DEFAULT_AUTONOMY);
	if (
		input.delegateToTediId &&
		!pickedByPerson &&
		!workstationAttach &&
		!(
			delegationAutonomy &&
			decideAutonomousAction({
				policy: delegationAutonomy,
				risk: directDelegationRisk(
					requestedDelegationWorkItemId,
					requestedWorkItem?.riskLevel,
				),
				content: turnContent,
				classId: "delegation:embodied",
			}).autoApprove &&
			// A selected Work Item is admitted on its own approvals instead.
			(requestedDelegationWorkItemId ||
				!homeDelegationReservedHighRiskActions(turnContent).length)
		)
	) {
		// An organization can let its owner's verified agent session brief its
		// own tedis directly (off by default). The brief is audited; the tedi's
		// writes keep their own approvals.
		const risk = directDelegationRisk(
			requestedDelegationWorkItemId,
			requestedWorkItem?.riskLevel,
		);
		const actingUserId = await authorizeVerifiedAgentBrief(context, {
			organizationId,
			content: turnContent,
			risk,
		});
		if (!actingUserId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"This delegation requires a human approval. Submit this task through Home without delegateToTediId so Home can prepare its approval card. Nothing was dispatched.",
			);
		await recordAgentBriefAudit(context, {
			organizationId,
			runId,
			actingUserId,
			tediId: input.delegateToTediId,
			tediSlug: delegateTarget?.slug,
			workItemId: requestedDelegationWorkItemId,
			risk,
			content: turnContent,
		});
	}
	// Org standing consent can replace the human click for non-critical work.
	// Certification and runtime dispatch checks remain independent of consent.
	const dispatchPolicy = workstationAttach
		? classifyWorkstationDispatch({
				autonomy: governancePolicy?.autonomy,
				content: turnContent,
				explicitHumanDelegation: Boolean(input.delegateToTediId),
				hasActingUser: Boolean(context.descopeUserId ?? context.user?.sub),
				runtimeRunning:
					delegateTarget?.runtimeStatus === "running"
						? true
						: delegateTarget?.runtimeStatus
							? false
							: null,
				// A warm workstation_leases seat means dispatch attaches to an
				// already-available workstation (no spawn/wake), so it is eligible
				// for the low-risk auto path. `null` means an unknown/failed lease
				// read and fails closed to approval.
				isolateWorkstationWarm: targetCapability.isolateWorkstationWarm,
				// The kernel only runs when there is NO explicit delegation, and
				// workstationAttach requires one — so a kernel route risk never
				// exists on this path (was `kernelResult?.route?.risk ?? null`,
				// which was always null here).
				routeRisk: null,
				workItemRisk: requestedWorkItem?.riskLevel,
			})
		: null;
	const autoApprovedAttach = dispatchPolicy?.autoDispatch === true;
	const workstationDispatchNow = autoApprovedAttach;
	const workstationIdentity =
		workstationAttach && delegateTarget
			? workstationDispatchIdentity({
					homeRunId: runId,
					target: delegateTarget,
				})
			: null;
	const workstationChildRunId = workstationIdentity?.deliveryKey ?? null;
	if (workstationIdentity && requestedDelegationWorkItemId)
		await inspectWorkstationDispatchAdmission(context, {
			organizationId,
			workItemId: requestedDelegationWorkItemId,
			targetTediId: delegateTarget!.id,
			runtimeRunId: workstationIdentity.runtimeRunId,
			now: createdAt,
		});
	const directExecutionRequirement: ExecutionRequirement = workstationAttach
		? requestedExecutionRequirement.success &&
			requestedExecutionRequirement.data.surface === "workstation"
			? requestedExecutionRequirement.data
			: {
					surface: "workstation",
					requiredCapabilities: ["process"],
					fallbackSurface: null,
					prohibitedSurfaces: [],
					satisfiable: true,
					reason:
						"the operator explicitly requested an interactive workstation attachment",
				}
		: {
				surface: "native",
				requiredCapabilities: [],
				fallbackSurface: "workstation",
				prohibitedSurfaces: [],
				satisfiable: true,
				reason:
					"the operator explicitly selected the Agent-runtime delegation surface",
			};
	return {
		homePlan,
		governancePolicy,
		sessionWriteAllowlist,
		priorCauseRead,
		kernelEligible,
		requestedDelegationWorkItemId,
		dispatchPolicy,
		autoApprovedAttach,
		workstationDispatchNow,
		workstationIdentity,
		workstationChildRunId,
		directExecutionRequirement,
	} as const;
}

export type MessageGovernance = Awaited<
	ReturnType<typeof applyMessageGovernance>
>;
