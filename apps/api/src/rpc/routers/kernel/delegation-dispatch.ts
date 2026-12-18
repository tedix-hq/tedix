/**
 * Kernel — authorization gate for supervised delegation.
 *
 * Mirrors the workstation-dispatch posture in dispatch-policy.ts. Dispatch
 * fails closed when any prerequisite is unknown or unmet.
 */
import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-evidence";
import type { DelegationCapabilityPlan } from "@tedix/api-contract/schemas/kernel-delegation";
import {
	decideAutonomousAction,
	humanReservedActionClasses,
} from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { PLATFORM_DEFAULT_AUTONOMY } from "@tedix/api-contract/utils/kernel-write-approval";
import { acceptedWorkRiskLevel } from "@tedix/db/queries/work-items/acceptance-labels";
import { delegationWorkItemTitle } from "./delegation-work-item-title";
import {
	type EarnedDelegationEnforcementMode,
	hasMatchingDelegationEntrustment,
} from "./delegation-authority-envelope";
import { requiresWorkstationLease } from "./delegation-execution-requirement";
import {
	type DispatchPolicyLayer,
	resolveLayeredDispatchPolicy,
} from "./dispatch-policy";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

const AVAILABLE_STATES = new Set(["running", "active"]);

/**
 * Hard ceiling on delegation chain depth (bounded depth).
 * Published supervisor-vs-swarm results show cross-agent error compounds past
 * ~8–10 handoffs, so a chain deeper than this is a runaway, not decomposition.
 * The kernel bounds the chain; breadth (a wider plan) is the correct answer to
 * "more work", not a deeper chain.
 */
export const MAX_DELEGATION_DEPTH = 10;

export interface DispatchDecision {
	canAutoDispatch: boolean;
	reason: string;
	mode: "auto" | "needs_approval" | "blocked" | "boot_unavailable" | "deferred";
	/**
	 * Who may decide a `needs_approval` hold. `agent` holds (earned-delegation
	 * ceilings, a target that requires approval, a high-risk route) route to the
	 * organization's designated approval tedi through the Work approval plane
	 * when one is configured and valid; `human` holds stay with the operator:
	 * an explicit operator hold, a layered policy deny, a speaker without
	 * approval authority (an agent approving would escalate that authority), and
	 * capability/availability holds, which are not approval questions. Absent
	 * on every other mode.
	 */
	approvalRoute?: DelegationApprovalRoute;
	/**
	 * Typed failure classification — present only for the hard-fail modes
	 * (`blocked`, `boot_unavailable`), so recorders persist a category instead
	 * of a bare string. `needs_approval` is a pending approval decision, not a
	 * failure, and stays unclassified.
	 */
	failure?: DelegationFailureClassification;
	/**
	 * Shadow-mode rollout signal: the target had no task-scoped grant matching
	 * this route, and `shadow` let the dispatch proceed anyway.
	 *
	 * It is a flag rather than a prefix on `reason` because `reason` is what an
	 * operator reads on the approval card. Smuggling a diagnostic through it
	 * meant every surface had to strip the marker back out, and the one that
	 * did not — Tedix OS — showed customers
	 * "earned-delegation-shadow: no matching task-scoped grant; target not
	 * active". Structured is also what a rollout actually wants to count.
	 */
	earnedDelegationShadow?: true;
}

export type DelegationApprovalRoute = "agent" | "human";

/**
 * Whether an embodied target presents a warm execution surface right now — keyed
 * on the actual warm signal per body kind, not on generic availability. No
 * network probe; both inputs are already on the card.
 *
 *  - Agent runtime: the runtime surface must be running/active.
 *  - embodied workstation: requires a real warm workstation lease
 *    (`hasWarmWorkstationLease`). An isolate is marked `embodied` from a warm
 *    lease or merely a configured `repoConfig.repoUrl`; the repo-only case has
 *    no running workstation, so a dispatch forces a cold on-demand spawn — the
 *    live no-lease first-turn (cold-503 / empty_assistant_message) failure. We
 *    therefore treat repo-only-without-lease as cold even when `availability` is
 *    "running" (the isolate body is up, but its workstation is not).
 *
 * Only called for `embodied === true` targets; a plain (non-embodied) isolate is
 * gated by the cheaper availability rule downstream (degrades to needs_approval,
 * a cheap DO wake — never refused here).
 */
function hasWarmEmbodiedSurface(card: TediCapabilityCard): boolean {
	return card.hasWarmWorkstationLease === true;
}

/**
 * Whether the instruction (not the target) needs an embodied execution surface —
 * shell, repo/files, a long-running process, browser automation, or a tool
 * write. This is the "needs" half of the (needs × capability) kind decision.
 *
 * The planner already classifies effort: `embodied` is exactly the budget for a
 * workstation profile/adapter (shell/files/coding/browser/long process — see
 * `HOME_EFFORT_CLASSES` in route-schema.ts). Read-only / conversational routes
 * (`single_read`, `multi_hop_read`, `fan_out`, or an unset effort) do not need a
 * body: a cold-bodied embodied target can serve them on its cognitive/isolate
 * dispatch path. So the predicate is true iff the route's effort class is
 * `embodied`.
 *
 * Keyed off the route alone (no card): the same predicate drives both the
 * work-order kind and the dispatch boot_unavailable gate, so a route that does
 * not need a body never mints a workstation.attach and is never refused for a
 * cold body.
 */
function routeNeedsEmbodiedSurface(route: KernelRouteDecision): boolean {
	return route.effortClass === "embodied";
}

/**
 * Authorization gate for delegating to a tedi. Fail closed — the only path to
 * `auto` is: a capability card exists, the target is active, the target's
 * capability envelope can carry the route's effort class (embodied work needs a
 * body or workstation adapter), organization autonomy permits the work or the
 * target does not require approval, the target holds relevant scope groups,
 * the speaker carries approval authority, and the route is not high-risk. Anything
 * else degrades to `needs_approval` (or `blocked` when there is no card at
 * all). The default when uncertain is never `auto`.
 *
 * Rule table (first match wins):
 *
 *  | #  | Condition                                          | mode            |
 *  |----|----------------------------------------------------|-----------------|
 *  | 1  | no card                                            | blocked         |
 *  | 2  | layered policy deny (session -> tedi -> org)       | needs_approval  |
 *  | 3a | embodied target + embodied route, body cold        | boot_unavailable|
 *  | 3b | embodied target + embodied route, body up but       | needs_approval  |
 *  |    |   workstation lease cold (warms own ws first turn) |                 |
 *  | 4  | availability not running/active                    | needs_approval  |
 *  | 5  | embodied route, target not embodied                | blocked         |
 *  | 6  | card.requiresApproval, no organization autonomy   | needs_approval  |
 *  | 7  | no relevant scopeGroups                             | needs_approval  |
 *  | 8  | speaker lacks approvalAuthority                    | needs_approval  |
 *  | 9  | route.risk === "high"                              | needs_approval  |
 *  | 9b | high-risk Work wording, speaker lacks authority    | needs_approval  |
 *  | 10 | all of the above satisfied                         | auto            |
 *
 * An `auto` verdict for a target already at its concurrent delegated-run
 * limit (`targetCapacity`) becomes `deferred`: capacity is not an approval
 * question, so the run waits with no approval card and is dispatched
 * automatically once the target has a free slot.
 *
 * Every `needs_approval` verdict carries `approvalRoute`. Rules 6 and 9 (and
 * the earned-delegation ceilings applied after this table) are `agent`: the
 * org's designated approval tedi may decide them through the Work approval
 * plane. Rules 2, 3b, 3c, 4, 5, 7 and 8, and an explicit operator hold, are
 * `human`.
 *
 * `boot_unavailable` is a refusal, distinct from `needs_approval`: it is not a
 * "human, decide" card but a "the body is cold, don't enqueue a child that will
 * fail its first turn" verdict. The supervised-dispatch path treats only `auto`
 * as dispatchable and only `needs_approval` as card-able, so a
 * `boot_unavailable` run records the refusal + reason and does nothing else.
 *
 * `gating` (optional) carries the session/tedi/org gating layers. Absent → no
 * layered opinion → behavior is exactly the pre-existing two-layer model.

 */
export function decideDelegationDispatch(input: {
	workOrderContent?: string;
	route: KernelRouteDecision;
	card: TediCapabilityCard | null;
	speaker: {
		approvalAuthority?: boolean;
		policyDelegationAuthority?: boolean;
	} | null;
	executionRequirement?: ExecutionRequirement;
	capabilityPlan?: DelegationCapabilityPlan;
	/**
	 * Layered gating policy (precedence session → tedi → org, deny short-circuits,
	 * fail-closed). All fields optional; when none are present the layered check
	 * defers and the gate is unchanged.
	 */
	gating?: {
		session?: DispatchPolicyLayer | null;
		tedi?: DispatchPolicyLayer | null;
		org?: DispatchPolicyLayer | null;
	} | null;
	/**
	 * Explicit operator instruction to park the delegation for later approval.
	 * This suppresses otherwise-authorized auto dispatch.
	 */
	operatorHeldForApproval?: boolean;
	/** Shadow records misses without changing dispatch; enforce gates them. */
	earnedDelegationEnforcement?: EarnedDelegationEnforcementMode;
	/**
	 * Whether the planner's concrete activity is in the active rollout
	 * allowlist. A named-tedi rollout can enforce even when the planner omits
	 * the activity; false then holds the route before autonomous dispatch.
	 */
	earnedDelegationActivityAllowed?: boolean;
	executionEnvironment?: string;
	/**
	 * Depth of this delegation in the parent→child→grandchild chain (a top-level
	 * Home turn is 0; the first delegated child dispatching further is 1; etc.).
	 * When absent it is treated as 0 (backward-compatible no-op). See
	 * MAX_DELEGATION_DEPTH — the published finding that error compounds past
	 * ~8–10 hops (decisions/agentic-kernel-architecture.md).
	 */
	delegationDepth?: number;
	/**
	 * The target's live delegated load against its configured concurrency
	 * limit. A target at its limit defers an otherwise automatic dispatch:
	 * stacking concurrent delegated turns on one tedi exhausts its isolate memory.
	 */
	targetCapacity?: { active: number; limit: number };
}): DispatchDecision {
	const decision = decideDelegationDispatchWithinCapacity(input);
	const capacity = input.targetCapacity;
	if (decision.mode !== "auto" || !capacity || capacity.active < capacity.limit)
		return decision;
	return {
		canAutoDispatch: false,
		mode: "deferred",
		reason: `capacity: target is already running ${capacity.active} of its ${capacity.limit} concurrent delegated runs; starts automatically when one finishes`,
		...(decision.earnedDelegationShadow
			? { earnedDelegationShadow: true as const }
			: {}),
	};
}

/**
 * True when the Work Home would create for this request is rated high risk at
 * acceptance (billing, payments, sign-in, permissions, outbound email and
 * similar wording). Such Work starts only with someone's approval: the owner
 * or admin who sent the request, or whoever approves Home's held delegation.
 */
export function homeDelegationWordingIsHighRisk(content: string | undefined) {
	return Boolean(
		content &&
		acceptedWorkRiskLevel({
			title: delegationWorkItemTitle(content),
			description: content,
			riskLevel: "medium",
			workKind: "operations",
		}) === "high",
	);
}

function decideDelegationDispatchWithinCapacity(
	input: Parameters<typeof decideDelegationDispatch>[0],
): DispatchDecision {
	const { route, card, speaker } = input;
	if (input.capabilityPlan?.missingCapabilities.length) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: `capability gap: ${input.capabilityPlan.missingCapabilities.join(", ")}; Home must reroute to an executor with an exact catalog mapping`,
			failure: { category: "capability", retryable: false },
		};
	}

	// Depth bound (fail closed, before the capability verdict): a delegation
	// chain deeper than MAX_DELEGATION_DEPTH is refused as a policy failure —
	// every cross-agent hop compounds error, so an unbounded parent→child→…
	// chain is a runaway, not work. Typed `policy` so recorders classify it.
	const depth = input.delegationDepth ?? 0;
	if (depth >= MAX_DELEGATION_DEPTH) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: `delegation depth ${depth} reached the maximum chain depth of ${MAX_DELEGATION_DEPTH}; widen the plan instead of deepening the delegation chain`,
			failure: { category: "policy", retryable: false },
		};
	}

	const verdict = computeDispatchVerdict({
		workOrderContent: input.workOrderContent,
		route,
		card,
		speaker,
		executionRequirement: input.executionRequirement,
		gating: input.gating,
	});

	// Hard-fail verdicts carry the typed failure so every recorder downstream
	// gets a category, not a string. Holds/promotions below only touch
	// auto/needs_approval, so classifying here is terminal for these modes.
	if (verdict.mode === "blocked" || verdict.mode === "boot_unavailable") {
		return { ...verdict, failure: classifyDelegationFailure(verdict.reason) };
	}

	if (
		input.earnedDelegationEnforcement === "enforce" &&
		input.earnedDelegationActivityAllowed === false
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: earnedHoldApprovalRoute(verdict),
			reason:
				"target is enrolled in earned-delegation enforcement, but the route omitted or selected an activity outside the rollout allowlist",
		};
	}

	const matchingEntrustment =
		card !== null &&
		hasMatchingDelegationEntrustment({
			card,
			route,
			executionRequirement: input.executionRequirement,
			capabilityPlan: input.capabilityPlan,
			environment: input.executionEnvironment ?? "production",
		});
	// Earned authority is a hard ceiling in enforce mode, including in open-
	// testing mode. Shadow mode is the explicit zero-grant rollout posture: it
	// preserves existing dispatch while recording the miss on the decision.
	if (!matchingEntrustment && input.earnedDelegationEnforcement === "enforce") {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: earnedHoldApprovalRoute(verdict),
			reason: `target lacks a matching ${input.executionEnvironment ?? "production"} entrustment for this route risk, task family, tools, and constraints`,
		};
	}
	const shadowMiss = !matchingEntrustment;

	if (input.operatorHeldForApproval && verdict.mode === "auto") {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "operator explicitly held dispatch for approval",
		};
	}

	return shadowMiss ? { ...verdict, earnedDelegationShadow: true } : verdict;
}

/**
 * An earned-delegation ceiling is agent-decidable only when the underlying
 * gate would otherwise have dispatched, or itself held for an agent-decidable
 * reason. A ceiling stacked on a human-only hold (policy deny, a speaker
 * without approval authority, a capability gap) must never let an agent
 * approval bypass that hold.
 */
function earnedHoldApprovalRoute(
	verdict: DispatchDecision,
): DelegationApprovalRoute {
	return verdict.mode === "auto" || verdict.approvalRoute === "agent"
		? "agent"
		: "human";
}

function computeDispatchVerdict(input: {
	workOrderContent?: string;
	route: KernelRouteDecision;
	card: TediCapabilityCard | null;
	speaker: {
		approvalAuthority?: boolean;
		policyDelegationAuthority?: boolean;
	} | null;
	executionRequirement?: ExecutionRequirement;
	gating?: {
		session?: DispatchPolicyLayer | null;
		tedi?: DispatchPolicyLayer | null;
		org?: DispatchPolicyLayer | null;
	} | null;
}): DispatchDecision {
	const { route, card, speaker } = input;
	const actionContent = input.workOrderContent
		? `${input.workOrderContent}\n${route.plannedToolIds.join("\n")}`
		: "";
	const autonomy = decideAutonomousAction({
		policy: input.gating?.org?.autonomy
			? {
					...input.gating.org.autonomy,
					askForClasses: [
						...(input.gating.org.autonomy.askForClasses ?? []),
						...(input.gating.tedi?.autonomy?.askForClasses ?? []),
						...(input.gating.session?.autonomy?.askForClasses ?? []),
					],
				}
			: undefined,
		risk: input.workOrderContent ? route.risk : "unknown",
		content: actionContent,
		classId: `delegation:${route.effortClass}`,
	});
	// Without an explicit organization autonomy policy the platform default
	// (organization-autonomy.v1.json) still lets low/medium-risk handoffs to the
	// org's own tedis through the soft holds below (a cold or inactive target, a
	// tedi that gates its own actions). It never overrides a deny, a critical
	// action, a capability gap or a speaker without authority.
	// A session-layer allow is the operator's standing approval for this exact
	// target in this conversation ("Always allow this session"): it clears the
	// same soft holds a one-off approval would, and nothing more.
	const sessionApproved = input.gating?.session?.effect === "allow";
	const handoffApproved =
		autonomy.autoApprove ||
		sessionApproved ||
		(!input.gating?.org?.autonomy &&
			input.gating?.org?.platformAutonomy !== false &&
			decideAutonomousAction({
				policy: PLATFORM_DEFAULT_AUTONOMY,
				risk: input.workOrderContent ? route.risk : "unknown",
				content: actionContent,
				classId: `delegation:${route.effortClass}`,
			}).autoApprove);
	if (actionContent && humanReservedActionClasses(actionContent).length) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: autonomy.reason,
		};
	}
	if (input.gating?.org?.autonomy && !handoffApproved) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: autonomy.reason,
		};
	}
	const needsWorkstation = input.executionRequirement
		? requiresWorkstationLease(input.executionRequirement)
		: routeNeedsEmbodiedSurface(route);

	if (input.executionRequirement?.satisfiable === false) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: input.executionRequirement.reason,
		};
	}

	// 1. No capability data → we cannot reason about authorization at all.
	if (!card) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason: "no capability data for target",
		};
	}

	// 2. Layered policy precedence (session → tedi → org). A deny at any layer
	//    short-circuits to a human decision (fail-closed); ALLOW/defer fall
	//    through to the existing gate (an allow never weakens the checks below).
	if (input.gating) {
		const layered = resolveLayeredDispatchPolicy(input.gating);
		if (layered.effect === "deny") {
			return {
				canAutoDispatch: false,
				mode: "needs_approval",
				approvalRoute: "human",
				reason: `dispatch denied by ${layered.layer} policy: ${layered.reason}`,
			};
		}
	}

	// 3. Embodied target + embodied route + no warm workstation lease: the
	//    execution surface is not warm. Split on whether the body itself is up:
	//
	//    3a. Body cold (isolate not running, availability not in AVAILABLE_STATES):
	//        Refuse (boot_unavailable). Enqueuing an embodied-effort child here is
	//        the live cold-503 / empty_assistant_message failure: the child spawns
	//        onto a dead surface and dies on its first turn. There is nothing for a
	//        human to approve until the body is up; this is the fail-closed floor.
	//
	//    3b. Body up, only the workstation lease cold (a running isolate carrying a
	//        configured repository but holding no warm `workstation_leases` seat): degrade to
	//        needs_approval, not a refusal. The isolate wakes on message (Agents
	//        SDK) and warms its own workstation on the first turn via
	//        open_computer, proven by the direct-delegate path, which warms
	//        and codes successfully where the old flat boot_unavailable dead-ended
	//        the kernel route. needs_approval is routed through the existing
	//        approve -> dispatch channel, so an approval recovers the path
	//        without any new dispatch infrastructure.
	//
	//    A read-only / conversational route to an embodied target never reaches
	//    here (gated on `routeNeedsEmbodiedSurface`); it degrades on the
	//    availability rule below, keeping kind and dispatch in lockstep.
	if (
		card.embodied === true &&
		needsWorkstation &&
		!hasWarmEmbodiedSurface(card)
	) {
		// "standby" is the default tier of an Agents-runtime tedi, not a dead
		// body: its Durable Object wakes on the dispatched message and warms its
		// own workstation on the first turn, exactly like the 3b case below.
		if (
			!AVAILABLE_STATES.has(card.availability) &&
			card.availability !== "standby"
		) {
			return {
				canAutoDispatch: false,
				mode: "boot_unavailable",
				reason:
					"target body is cold; isolate is not running and no warm workstation lease exists; refusing dispatch instead of enqueuing a child that fails its first turn",
			};
		}
		if (!handoffApproved)
			return {
				canAutoDispatch: false,
				mode: "needs_approval",
				approvalRoute: "human",
				reason:
					"embodied work for an isolate with a cold workstation lease; approve to dispatch, then the tedi warms its own workstation on the first turn",
			};
	}

	// 3c. Warm workstation lease, but the workstation environment is not ready
	//     (deps still installing). The lease is up (we passed rule 3), so this is
	//     not a cold body — but dispatching a coding task now lands the tedi in a
	//     "vitest not found"/`depsReady:false` mid-task failure. Hold "warming"
	//     (needs_approval) until the env is environment-ready; the workstation already
	//     self-bootstraps its deps, so a retry clears it. Scoped to a repository
	//     target (hasRepository) — browser/shell embodied work has no deps notion
	//     and is unaffected. Fail-soft: `environmentReady` defaults to false only when
	//     a warm lease exists but has no readiness metadata, which a served lease
	//     always has, so this does not over-fire. This makes workstation readiness
	//     a control-plane preflight (CMA "prove the tier is ready before delegate")
	//     rather than something the tedi discovers mid-task.
	if (
		!handoffApproved &&
		card.embodied === true &&
		needsWorkstation &&
		card.hasRepository === true &&
		card.hasWarmWorkstationLease === true &&
		card.environmentReady === false
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason:
				"workstation warming: the workstation is up but not yet environment-ready (deps installing); holding until depsReady, then retry",
		};
	}

	// 4. A gated target that is not active would need a wake, so hold it for an
	//    operator. An explicitly autonomous target may wake for a cognitive turn:
	//    its scope, speaker authority, and route-risk checks still run below. The
	//    embodied cold-body refusal above remains non-promotable.
	if (
		!handoffApproved &&
		!AVAILABLE_STATES.has(card.availability) &&
		card.requiresApproval
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "target not active",
		};
	}

	// 5. Embodied work needs an embodied capability envelope. That can be a
	//    runtime body or an isolate tedi with a workstation adapter. No approval
	//    can make a bodiless target able to do it, so this is a capability
	//    block, not an approval question. `answerEmbodiedMismatch` answers in
	//    Home with who can do it before the gate runs; this rule is the floor
	//    for callers that skipped it.
	if (needsWorkstation && card.embodied === false) {
		return {
			canAutoDispatch: false,
			mode: "blocked",
			reason:
				"capability gap: embodied work targeted at a tedi without body/workstation capability",
		};
	}

	// Organization autonomy authorizes the handoff; the runtime still gates
	// critical tool effects when they are attempted.
	if (card.requiresApproval === true && !handoffApproved) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "agent",
			reason: "target requires approval for its actions",
		};
	}

	// 7. Target is not authorized for anything relevant — no scope groups means
	//    we cannot say it can do the work within its grant.
	if (card.scopeGroups.length === 0) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "target has no authorized scope groups",
		};
	}

	// Members need owner/admin authority. An admitted external agent may rely on
	// an existing standing-policy allow, but never creates that allow itself.
	if (
		!speaker?.approvalAuthority &&
		!(speaker?.policyDelegationAuthority && handoffApproved)
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "speaker lacks approval authority",
		};
	}

	// 9. High-risk route → always require a human in the loop.
	if (route.risk === "high") {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "agent",
			reason: "route classified as high risk",
		};
	}

	// An owner or admin who asks for high-risk Work approves it by asking. An
	// agent relying on standing policy cannot, so a person or the approval
	// tedi decides before the tedi starts.
	if (
		!speaker?.approvalAuthority &&
		homeDelegationWordingIsHighRisk(input.workOrderContent)
	) {
		return {
			canAutoDispatch: false,
			mode: "needs_approval",
			approvalRoute: "agent",
			reason:
				"the request mentions billing, payments, sign-in, permissions, outbound messages or similar, so its Work is high risk and needs approval before the tedi starts",
		};
	}

	// 10. Every condition holds → authorized supervised auto-dispatch.
	return {
		canAutoDispatch: true,
		mode: "auto",
		reason:
			"authorized operator delegating to an active in-scope target with no high-risk signal",
	};
}

// ---------------------------------------------------------------------------
// Typed failure taxonomy
// ---------------------------------------------------------------------------

/**
 * - capability: the target cannot do the work (missing tool/body/skill) —
 *   retry against the same target is futile.
 * - policy: an authorization/approval/scope gate said no — futile until a
 *   human or policy change acts.
 * - quality: the work ran but the output failed the contract (overclaim,
 *   unmet criteria) — a retry may pass.
 * - runtime: the target's execution surface failed (cold body, crash,
 *   dropped run) — retryable once the surface recovers.
 * - transport: the hop itself failed (timeout, network) — retry is the
 *   designed response.
 */
export type DelegationFailureCategory =
	| "capability"
	| "policy"
	| "quality"
	| "runtime"
	| "transport";

export interface DelegationFailureClassification {
	category: DelegationFailureCategory;
	retryable: boolean;
}

/**
 * First-match-wins over the failure text. Order constraints:
 * - transport before runtime: "dispatch timed out before the child runtime
 *   published events" is a hop failure even though it names the runtime.
 * - runtime before policy/capability: boot/cold-body refusals mention the
 *   workstation surface, not grants.
 * - capability last of the futile pair: policy words (scope, approval,
 *   denied) are more specific than capability words.
 */
const DELEGATION_FAILURE_RULES: Array<{
	category: DelegationFailureCategory;
	retryable: boolean;
	pattern: RegExp;
}> = [
	{
		category: "transport",
		retryable: true,
		pattern:
			/timed?\s?out|timeout|dispatch_timeout|fetch failed|network|econn|socket|unreachable|\b50[234]\b/i,
	},
	{
		category: "runtime",
		retryable: true,
		pattern:
			/runtime_unavailable|runtime_dropped|runtime error|\bboot\b|\bcold\b|not running|crash|empty_assistant_message|internal error|\b500\b/i,
	},
	{
		category: "policy",
		retryable: false,
		pattern:
			/denied|approval|unauthoriz|not authorized|forbidden|\b403\b|permission|policy|scope/i,
	},
	{
		category: "capability",
		retryable: false,
		pattern:
			/capabilit|unsupported|no such tool|unknown tool|missing tool|not embodied|lacks/i,
	},
	{
		category: "quality",
		retryable: true,
		pattern: /overclaim|fabricat|criteria|partial result|unverified/i,
	},
];

/**
 * Classify a delegation failure into the typed taxonomy. Pure and total: any
 * text yields a verdict. `evidence.overclaim` (the claim-vs-evidence verdict)
 * outranks the text — an overclaim is a quality failure even when the recorded
 * error says something else or nothing at all. Unknown text defaults to
 * runtime/retryable: blaming infra is safe; capability/quality verdicts feed
 * selection priors, so they must come from a matched signal, not a fallback.
 */
export function classifyDelegationFailure(
	errorText: string,
	evidence?: { overclaim?: boolean },
): DelegationFailureClassification {
	if (evidence?.overclaim === true) {
		return { category: "quality", retryable: true };
	}
	const text = (errorText ?? "").trim();
	for (const rule of DELEGATION_FAILURE_RULES) {
		if (rule.pattern.test(text)) {
			return { category: rule.category, retryable: rule.retryable };
		}
	}
	return { category: "runtime", retryable: true };
}
