import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { StewardCloseoutTargetsSchema } from "@tedix/api-contract/schemas/steward-closeout";
import { countActiveDelegatedRunsByTedi } from "@tedix/db/queries/kernel-run-reads";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { chunkAnswerForDelivery } from "./answer-delivery";
import type { KernelContext } from "./context-types";
import { resolveDelegationApprover } from "./delegation-approver";
import { decideDelegationDispatch } from "./delegation-dispatch";
import {
	deriveExecutionRequirement,
	workDeclaresPush,
} from "./delegation-execution-requirement";
import {
	DELEGATION_LOAD_WINDOW_MS,
	delegationCapacity,
} from "./delegation-load";
import { buildDelegationWorkOrder } from "./delegation-work-order";
import {
	approvalHeldDelegationIntent,
	resolveEarnedDelegationEnforcement,
} from "./dispatch-policy";
import { answerEmbodiedMismatch } from "./embodied-reroute";
import type { KernelResult, KernelTurnInput } from "./kernel-types";
import {
	buildModelHomePlan,
	kernelPlanAssistantContent,
} from "./plan-dispatch";
import {
	finalizeKernelRouteDecision,
	renderDelegationResponse,
	renderRouteResponse,
	type HomeDelegationEvidence,
} from "./route-response";
import { readConversationSessionPolicyLayer } from "./session-policy";
import { readOrgDispatchPolicyLayer } from "./tedi-delegation-policy";
import { workWriteGateway } from "./work-write-gateway";

/** Prepare the route's plan or dispatch verdict and deliver its reply. */
export async function executeKernelRoute(
	args: KernelTurnInput,
	content: string,
	context: KernelContext,
	plannedRoute: KernelResult["route"],
	plannerStreamedAnswer: boolean,
) {
	const {
		db,
		env,
		organizationId,
		contextCache,
		descopeUserId,
		externalAgentPrincipalId,
		content: inputContent,
		conversationId,
		runId,
		workItemId,
		onProgress,
		sessionPolicy,
		delegationDepth,
		parentTediId,
		requesterTediId,
	} = args;
	let route = finalizeKernelRouteDecision(
		plannedRoute,
		context.delegationAvailable,
	);
	const homePlan =
		route.routeKind === "propose_tedi_plan" && runId && args.planRequest
			? buildModelHomePlan({
					route,
					roster: context.tedis,
					runId,
					...args.planRequest,
					maxOwners: env.KERNEL_MAX_PLAN_OWNERS,
				})
			: null;
	if (
		route.routeKind === "propose_tedi_plan" &&
		args.planRequest &&
		!homePlan
	) {
		route = {
			...route,
			routeKind: "ask_human",
			plan: null,
			clarifyingQuestion:
				"I couldn't draft a valid plan for the available tedis. Which tedis should take the separate tasks?",
		};
	}
	const workGateway = workWriteGateway(route, context.apps);
	if (workGateway && route.toolIntent) {
		route = {
			...route,
			toolIntent: { ...route.toolIntent, appSlug: workGateway },
		};
	}

	// Workstation work for a tedi without a workstation or coding environment
	// cannot be approved into existence: answer in Home with who carries one
	// or what to connect.
	const pushDeclared =
		route.routeKind === "delegate_tedi" &&
		(args.repositoryPublication === "git_push" ||
			(workItemId !== undefined &&
				workDeclaresPush(
					await getWorkItemById(db, workItemId, organizationId),
				)));
	route = answerEmbodiedMismatch({
		content: inputContent,
		context,
		decision: route,
		pushDeclared,
	});

	// Live delegated load: hold a target already at its concurrency limit.
	// A failed read applies no capacity hold.
	let delegationLoad: Map<string, number> = new Map();
	if (route.routeKind === "delegate_tedi" && route.targetTediId) {
		try {
			delegationLoad = await countActiveDelegatedRunsByTedi(db, {
				organizationId,
				updatedSince: new Date(
					Date.now() - DELEGATION_LOAD_WINDOW_MS,
				).toISOString(),
			});
		} catch (error) {
			console.warn(
				"[kernel] delegated load read failed; no capacity hold applied",
				{ exception: safeExceptionTopology(error) },
			);
		}
	}

	// delegate_tedi authorization evidence: when the planner names a target that
	// carries a capability card, construct the work order + the fail-closed
	// dispatch verdict and record them. The runtime body consumes the verdict for
	// supervised dispatch when the gate allows it.
	// `approvalAuthority` is the real flag derived in `assembleHomeContext` from
	// the operator's org member role (owner/admin → true). Only the bounded
	// approval flag is threaded here, not the full Speaker Authority envelope.
	let delegation: HomeDelegationEvidence | null = null;
	if (route.routeKind === "delegate_tedi" && route.targetTediId) {
		const card =
			context.tedis.find((t) => t.id === route.targetTediId)?.capability ??
			null;
		// Layered dispatch gating (precedence session → tedi → org, deny
		// short-circuits, fail-closed):
		//   - session: the caller's conversation-scoped layer, else the stored
		//              standing decisions of this conversation ("Always allow
		//              this session"), read for the route's exact target.
		//   - tedi:    the target tedi's policy pack `gatingPolicy`, already parsed
		//              onto the capability card during assembly.
		//   - org:     the org's active policy pack `gatingPolicy`, read here via
		//              the same query shape as `readOrgGovernancePolicy`.
		// All three are null/absent unless a `gatingPolicy` is configured, so a
		// deployment with none keeps the pre-existing two-layer behavior.
		const orgPolicy = await readOrgDispatchPolicyLayer(
			db,
			organizationId,
			contextCache ? { cache: contextCache, trace: context.cache } : undefined,
		);
		const sessionLayer =
			sessionPolicy ??
			(await readConversationSessionPolicyLayer(db, {
				organizationId,
				conversationId,
				targetTediId: route.targetTediId,
			}));
		const executionRequirement = deriveExecutionRequirement(
			content,
			route,
			pushDeclared,
		);
		const executionEnvironment =
			(env as unknown as { ENVIRONMENT?: string }).ENVIRONMENT ?? "development";
		const earnedDelegationEnforcement = resolveEarnedDelegationEnforcement({
			policy: orgPolicy?.earnedDelegation,
			activityId: route.targetActivityId,
			tediId: route.targetTediId,
			environment: executionEnvironment,
		});
		const earnedDelegationActivityAllowed =
			route.targetActivityId !== null &&
			(orgPolicy?.earnedDelegation?.activityIds.includes(
				route.targetActivityId,
			) ??
				false);
		const stewardCloseoutTargets =
			args.stewardCloseoutTargets === undefined
				? undefined
				: StewardCloseoutTargetsSchema.parse(args.stewardCloseoutTargets);
		if (stewardCloseoutTargets) {
			const owner = descopeUserId
				? await getMemberByUserId(db, organizationId, descopeUserId)
				: null;
			if (
				owner?.status !== "active" ||
				!["owner", "admin"].includes(owner.role)
			)
				throw baseErrorConstructors.FORBIDDEN({
					message:
						"Steward closeout requires the original active owner request",
				});
			for (const target of stewardCloseoutTargets) {
				const item = await getWorkItemById(db, target.id, organizationId);
				if (
					!item ||
					item.version !== target.expectedWorkItemVersion ||
					item.disposition !== "accepted" ||
					item.stewardType !== "tedi" ||
					item.stewardId !== route.targetTediId ||
					item.id === workItemId
				)
					throw baseErrorConstructors.CONFLICT({
						message:
							"Steward closeout target is changed, unavailable or outside the selected tedi's stewardship",
					});
			}
		}
		const workOrder = buildDelegationWorkOrder({
			stewardCloseoutTargets,
			route,
			card,
			userContent: content,
			traceExcerpts: context.history
				.slice(-4)
				.map((message) => `${message.role}: ${message.content}`),
			executionRequirement,
			executionEnvironment,
			authorityMode: earnedDelegationEnforcement,
		});
		workOrder.autonomyPolicyPack = orgPolicy?.autonomy?.policyPack;
		delegation = {
			workOrder,
			decision: decideDelegationDispatch({
				workOrderContent: content,
				route,
				card,
				executionRequirement,
				capabilityPlan: workOrder.capabilityPlan,
				// End to end: this run's own chain depth gates whether it may
				// delegate further (a chain past MAX_DELEGATION_DEPTH is refused).
				delegationDepth,
				speaker: {
					approvalAuthority: context.speaker?.approvalAuthority ?? false,
					policyDelegationAuthority: Boolean(externalAgentPrincipalId),
				},
				gating: {
					session: sessionLayer,
					tedi: card?.dispatchPolicy ?? null,
					org: orgPolicy,
				},
				operatorHeldForApproval: approvalHeldDelegationIntent(inputContent),
				earnedDelegationEnforcement,
				earnedDelegationActivityAllowed,
				executionEnvironment,
				targetCapacity: card
					? delegationCapacity(card, delegationLoad)
					: undefined,
			}),
		};
		// Agent-in-the-loop: an agent-routable hold goes to the org's designated
		// approval tedi when one resolves and is independent of this work.
		if (
			delegation.decision.mode === "needs_approval" &&
			delegation.decision.approvalRoute === "agent"
		) {
			const resolution = await resolveDelegationApprover({
				db,
				env: env as unknown as { TEDI_SERVICE?: Fetcher; ENVIRONMENT?: string },
				organizationId,
				designation: orgPolicy?.delegationApprover,
				targetTediId: route.targetTediId,
				parentTediId,
				requesterTediId,
				delegationDepth,
			});
			delegation.approver = resolution.approver;
			delegation.approverUnavailableReason = resolution.reason;
		}
	}

	// The durable assistant message is the source of truth: render it first so the
	// run row always has a final answer even when streaming is unavailable or
	// fails. Delivery below never changes the route or the durable answer.
	let assistantContent = homePlan
		? kernelPlanAssistantContent(homePlan)
		: renderRouteResponse(route);
	if (route.routeKind === "delegate_tedi") {
		assistantContent = renderDelegationResponse(route, delegation);
	}

	// Progressive delivery for every route the planner did not already stream
	// (otherwise a delegate_tedi turn shows nothing until the terminal patch).
	//   - answer_in_home: the single streaming route pass already emitted the
	//     answer deltas — unless the post-verdict guard downgraded the decision
	//     after the stream, in which case nothing was emitted and the rendered
	//     text is delivered deterministically below.
	//   - every other route: the rendered acknowledgement (delegation ack,
	//     approval card text, clarifying question, workflow confirmation) is
	//     delivered as deterministic word-boundary deltas. No LLM pass — those
	//     texts are contracts rendered by code, not prose to refine.
	// Delivery only: none of this changes the route or the durable answer.
	if (onProgress && !plannerStreamedAnswer) {
		try {
			onProgress({ stage: "Answering", phase: "generating" });
		} catch {
			// Advisory only.
		}
		for (const chunk of chunkAnswerForDelivery(assistantContent)) {
			try {
				onProgress({
					stage: "Answering",
					phase: "generating",
					answerDelta: chunk,
				});
			} catch {
				// Advisory only.
			}
		}
	}
	return {
		route,
		...(homePlan ? { homePlan } : {}),
		workWriteGateway: workGateway,
		delegation,
		assistantContent,
	};
}
