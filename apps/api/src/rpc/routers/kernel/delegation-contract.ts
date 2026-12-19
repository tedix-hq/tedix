import type {
	DelegationBudget,
	DelegationContract,
} from "@tedix/api-contract/schemas/kernel-delegation";
import { verificationFailurePolicyClause } from "./delegation-verification";
import type { HomeEffortClass, KernelRouteDecision } from "./route-schema";

/**
 * Safety backstops leave room for discovery, source reads and recovery within
 * each task class. Explicit caller limits still win. The native runtime
 * durably enforces counts and deadlines; these are not completion targets.
 */
const EFFORT_CONTRACT_CAPS: Record<
	HomeEffortClass,
	{ maxToolCalls: number; deadlineMs: number; deadlineLabel: string }
> = {
	single_read: {
		maxToolCalls: 12,
		deadlineMs: 600_000,
		deadlineLabel: "~10 minutes",
	},
	multi_hop_read: {
		maxToolCalls: 40,
		deadlineMs: 1_800_000,
		deadlineLabel: "~30 minutes",
	},
	fan_out: {
		maxToolCalls: 80,
		deadlineMs: 3_600_000,
		deadlineLabel: "~60 minutes",
	},
	embodied: {
		maxToolCalls: 160,
		deadlineMs: 7_200_000,
		deadlineLabel: "~120 minutes",
	},
};

// Use the middle read budget if the planner has no applicable effort class.
const DEFAULT_CONTRACT_EFFORT_CLASS: HomeEffortClass = "multi_hop_read";

const DELEGATION_FAILURE_POLICY =
	'fail_closed — if you cannot meet the criteria, say so explicitly and begin the answer with "Partial result:"';

/**
 * Derive evidence-based success criteria from the route without relying on
 * planner-written contract text. Caller caps override the runtime budget
 * field by field; the contract hints describe the effort-class defaults.
 */
export function deriveDelegationContract(
	route: KernelRouteDecision,
	{
		budget,
		verifyCommand,
	}: {
		budget?: DelegationBudget;
		verifyCommand?: string | null;
	} = {},
): {
	contract: DelegationContract;
	budget: DelegationBudget;
} {
	const caps =
		EFFORT_CONTRACT_CAPS[route.effortClass ?? DEFAULT_CONTRACT_EFFORT_CLASS];
	// Write-shaped work is judged on proof of the mutation; read work on
	// proof of the facts read.
	const writeShaped =
		route.effortClass === "embodied" ||
		route.routeKind === "propose_tool_write";
	// Read answers are relayed to the operator, often verbatim: plain-language
	// sources keep them readable, where raw fact or record ids and a working
	// preamble made a CFO memory check fail review (Work 97e827c5).
	const successCriteria = [
		writeShaped
			? "every claimed action cites the mutating tool call result that performed it"
			: "the answer states the specific facts read and names in plain words where each came from (memory, a named document or record, a tool); raw fact or record IDs appear only if the request asks for them",
		...(writeShaped
			? []
			: [
					"the reply starts with the answer itself, with no working notes or preamble",
				]),
		...(route.effortClass === "fan_out"
			? [
					"every branch is accounted for in the reply, including branches that returned nothing",
				]
			: []),
		"anything the output contract asks for that is not delivered is named explicitly as missing",
	];
	return {
		contract: {
			successCriteria,
			budgetHint: `at most ${caps.maxToolCalls} tool calls; the runtime stops further tool dispatch when exhausted`,
			deadlineHint: `${caps.deadlineLabel} of wall clock; the runtime aborts active inference and tool transport at the deadline and records a partial result`,
			failurePolicy: verifyCommand
				? `${DELEGATION_FAILURE_POLICY}; ${verificationFailurePolicyClause()}`
				: DELEGATION_FAILURE_POLICY,
		},
		budget: {
			maxToolCalls: budget?.maxToolCalls ?? caps.maxToolCalls,
			deadlineMs: budget?.deadlineMs ?? caps.deadlineMs,
			...(budget?.maxTokens != null ? { maxTokens: budget.maxTokens } : {}),
			...(budget?.maxUsd != null ? { maxUsd: budget.maxUsd } : {}),
		},
	};
}
