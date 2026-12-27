import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import type {
	DelegationBudget,
	DelegationWorkOrder as ContractDelegationWorkOrder,
} from "@tedix/api-contract/schemas/kernel-delegation";
import type { StewardCloseoutTargets } from "@tedix/api-contract/schemas/steward-closeout";
import {
	type EarnedDelegationEnforcementMode,
	selectDelegationAuthorityEnvelope,
} from "./delegation-authority-envelope";
import { buildDelegationCapabilityPlan } from "./delegation-capabilities";
import { deriveDelegationContract } from "./delegation-contract";
import {
	deriveExecutionRequirement,
	requiresWorkstation,
} from "./delegation-execution-requirement";
import {
	delegationRequestContent,
	isOwnMachineRequest,
	isWorkspaceAppRequest,
} from "./delegation-request-classifiers";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

export type DelegationWorkOrder = ContractDelegationWorkOrder & {
	/** Persisted with delegationWorkOrder in run metadata. */
	capabilityPlanDecision?: ReturnType<typeof buildDelegationCapabilityPlan>;
};

// ---------------------------------------------------------------------------
// Bounds apply to summaries and guidance, never to the accepted source request.
// ---------------------------------------------------------------------------

const MAX_OBJECTIVE_LEN = 600;
const MAX_OUTPUT_CONTRACT_LEN = 400;
const MAX_LABEL_LEN = 200;
const MAX_GUIDANCE_ITEMS = 8;
const MAX_VERIFY_COMMAND_LEN = 500;

/**
 * Bounded tool guidance for a coding work order. The signal is
 * `requiredProofKind === "code"` — set by `tedix ask --require-code-proof` or
 * derived from an execution requirement that includes `repository_edit` —
 * never a text heuristic over the objective. Inserted ahead of the
 * card-derived scope/app lines so the guidance cap trims those, not these.
 */
const CODING_TOOL_GUIDANCE: readonly string[] = [
	"Batch related shell commands into ONE exec script per step instead of one call per command.",
	"Read production D1 and Worker logs through cloudflare_tedix.execute (read-only) instead of guessing from code.",
	"Verify in your own scoped view: inboxes and lists are scoped to the caller, so reproduce with the operator's exact command and scope.",
	"Write one progress line in your reply text after each step (what ran, what it showed).",
];
const MAX_BOUNDARY_ITEMS = 8;
// Rich handoffs: a bounded slice of recent conversation/route rationale lines
// carried into the work order so context is not lost across the kernel→tedi hop.
// Capped tight so it never balloons the child's first-turn prompt.
const MAX_TRACE_EXCERPTS = 4;
const MAX_ITEM_LEN = 200;

function clamp(value: string, max: number): string {
	const trimmed = value.trim();
	if (trimmed.length <= max) return trimmed;
	return `${trimmed.slice(0, max - 1).trimEnd()}…`;
}

function boundedList(items: string[], maxItems: number): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const raw of items) {
		const item = clamp(raw, MAX_ITEM_LEN);
		if (!item || seen.has(item)) continue;
		seen.add(item);
		out.push(item);
		if (out.length >= maxItems) break;
	}
	return out;
}

/**
 * Construct the four-field work order from the route decision + the user's
 * message + the target's capability card.
 *
 * - objective:      concise statement of what to accomplish (the route
 *                   rationale steers it; falls back to the user's ask). No
 *                   step-by-step — that is Cognition's over-prescription trap.
 * - outputContract: what to hand back (the route's answer/evidence shape if
 *                   present, else a generic "summary + evidence" contract).
 * - toolGuidance:   derived from the card's actual scopeGroups/apps — steer
 *                   the worker to the scopes it genuinely holds.
 * - boundaries:     a no-fabrication clause, "do not exceed assigned scopes",
 *                   and any approval note.
 */
export function buildDelegationWorkOrder(input: {
	stewardCloseoutTargets?: StewardCloseoutTargets;
	route: KernelRouteDecision;
	card: TediCapabilityCard | null;
	userContent: string;
	/**
	 * Optional caller-supplied bounded-authority caps for this delegation.
	 * Caller caps are explicit authority and win per-field; the effort-class
	 * caps derived by `deriveDelegationContract` fill only the gaps, so every
	 * work order carries a budget the dispatch path threads into the child run
	 * metadata. All caps stay advisory to the executor/policy layer.
	 */
	budget?: DelegationBudget;
	/**
	 * Rich handoffs: optional bounded trace excerpts (e.g. the last 2-3
	 * conversation-history lines + the route rationale) the caller supplies so the
	 * delegated child does not lose context across the kernel→tedi hop. Clamped,
	 * deduped, and capped at MAX_TRACE_EXCERPTS here.
	 */
	traceExcerpts?: string[];
	executionRequirement?: ExecutionRequirement;
	/** Runtime environment used to bind a matching earned-authority envelope. */
	executionEnvironment?: string;
	/** Shadow preserves legacy dispatch without a grant; enforce fails closed. */
	authorityMode?: EarnedDelegationEnforcementMode;
	/**
	 * Output-schema task mode (opt-in Tedix result-contract pattern): an
	 * optional, caller-supplied JSON Schema the
	 * child's final answer must satisfy. Caller-supplied bounded authority —
	 * exactly like `budget` above — not currently populated by the live
	 * auto-route caller. This is a deliberate deferral: the kernel
	 * route-planner LLM (`KernelRouteDecisionSchema` / `route-planner.ts`)
	 * does not emit this field in this batch, since wiring it there touches
	 * the live Azure-strict structured-output route-decision contract and
	 * needs eval verification not built here.
	 */
	outputSchema?: Record<string, unknown> | null;
	/**
	 * Exact command the child must run in its own environment and quote under
	 * `Verification output:` before it reports; Home treats a success report
	 * without that section as partial. Clamped to the schema bound.
	 */
	verifyCommand?: string | null;
	/**
	 * Proof kind the tracking Work Item will demand. `"code"` is the coding
	 * signal for the coding tool guidance; it also follows from an execution
	 * requirement that includes `repository_edit`.
	 */
	requiredProofKind?: "code" | "terminal_execution" | null;
	/** The Workspace the Home turn was sent from; names where its apps live. */
	workspace?: {
		id: string;
		name: string;
		workpiece?: { kind: "gadget" | "output"; id: string; name: string };
	} | null;
}): DelegationWorkOrder {
	const { route, card, userContent, traceExcerpts, outputSchema } = input;
	const verifyCommand = input.verifyCommand?.trim()
		? clamp(input.verifyCommand.trim(), MAX_VERIFY_COMMAND_LEN)
		: null;
	const executionRequirement =
		input.executionRequirement ??
		deriveExecutionRequirement(userContent, route);
	const capabilityPlanDecision = buildDelegationCapabilityPlan({
		stewardCloseoutTargets: input.stewardCloseoutTargets,
		content: userContent,
		route,
		requirement: executionRequirement,
		card,
	});
	const capabilityPlan = capabilityPlanDecision.capabilityPlan ?? undefined;
	const authorityEnvelope = card
		? selectDelegationAuthorityEnvelope({
				card,
				route,
				executionRequirement,
				capabilityPlan,
				environment: input.executionEnvironment ?? "production",
			})
		: null;

	const targetTediId = (route.targetTediId ?? card?.tediId ?? "").trim();
	const targetTediLabel = clamp(
		route.targetTediLabel ?? card?.name ?? card?.slug ?? "the target tedi",
		MAX_LABEL_LEN,
	);

	const sourceContent = userContent ?? "";

	// Objective: prefer the route rationale (the kernel's grounded read of the
	// ask), but anchor it to the user's request so the worker has the verbatim
	// intent. Deliberately a goal statement, not a procedure.
	const rationale = (route.rationale ?? "").trim();
	const objective = clamp(
		rationale
			? `Deliver on this request for the operator: "${sourceContent}". Context for why this is yours: ${rationale}`
			: `Deliver on this request for the operator: "${sourceContent}".`,
		MAX_OBJECTIVE_LEN,
	);

	// Output contract: prefer the route's stated answer/evidence expectation,
	// otherwise a generic, contract-shaped (not procedural) expectation.
	const answer = (route.answer ?? "").trim();
	const evidence = (route.evidenceExpectation ?? "").trim();
	const contractSeed = evidence || answer;
	const outputContract = clamp(
		contractSeed
			? `Return: ${contractSeed}`
			: "Return a concise result with the evidence (sources/tool outputs) that supports it.",
		MAX_OUTPUT_CONTRACT_LEN,
	);

	// Tool guidance: steer the worker to its actual capabilities. Scope groups
	// are the authorization surface; apps are the product surface.
	const guidanceSeeds: string[] = [];
	const readingContext = [sourceContent, ...(traceExcerpts ?? [])]
		.map(delegationRequestContent)
		.join("\n");
	const appEdit = isWorkspaceAppRequest(sourceContent, route);
	if (appEdit)
		guidanceSeeds.push(
			"This is a Tedix workspace app, not a repository: never open_computer or clone a repo. Use Code Mode (tedix_mcp_code). Attached files arrive with this message; do not fetch their OS links.",
			// Children guessed these result shapes, read undefined and gave up.
			input.workspace?.workpiece?.kind === "gadget"
				? `The open app is "${input.workspace.workpiece.name}": get_os_gadget_code({ workspaceId: "${input.workspace.id}", gadgetId: "${input.workspace.workpiece.id}" }).`
				: input.workspace
					? `Find the app with list_os_gadgets({ workspaceId: "${input.workspace.id}" }), which returns { items: [{ id, name }] }; then get_os_gadget_code({ workspaceId, gadgetId }).`
					: "Find the app with list_os_workspaces, then list_os_gadgets({ workspaceId }), which returns { items: [{ id, name }] }; then get_os_gadget_code({ workspaceId, gadgetId }).",
			"get_os_gadget_code returns { code: { revisionId, files: { [path]: text } } }. Files are large: search them inside the same Code Mode call and return only the lines you need.",
			"Propose exact before/after replacements with propose_os_app_edit without asking first: the draft changes nothing until a person accepts it. Report its previewUrl and what changed.",
		);
	// OS links to workspace files and outputs are not readable web pages.
	if (
		/https?:\/\/\S+/i.test(
			readingContext.replace(/https?:\/\/\S+\/outputs\/[\w-]+\)?/gi, " "),
		) ||
		/\b(?:read|summari[sz]e|fetch)\b[^.!?\n]{0,80}\b(?:page|article|website)\b/i.test(
			readingContext,
		)
	) {
		guidanceSeeds.push(
			"Read source pages with native browser_markdown({ url }) before summarizing; cite the fetched claims. A URL or headline alone is not article content.",
			"An empty planned MCP tool list is not a tool-free instruction. Use the runtime-authorized reader; browser approval, hostname, budget and delegation limits still apply.",
		);
	}
	// Native work stays native until a concrete runtime ceiling returns a typed
	// workstation fallback. Do not turn lease warmth into a second routing
	// authority.
	const ownMachine = isOwnMachineRequest(sourceContent);
	if (ownMachine)
		guidanceSeeds.push(
			"This is the person's own computer: list_machines, pick the online one named for them, then run_machine_command. Ask only if that is unclear. open_computer is a cloud computer and cannot reach it.",
			"For work over a minute, use run_machine_command with background: true and end your turn. Tedix wakes you in this conversation when it ends; then read its output and report.",
		);
	const codingTask =
		input.requiredProofKind === "code" ||
		executionRequirement.requiredCapabilities.includes("repository_edit");
	const checkoutCodingTask =
		codingTask &&
		!ownMachine &&
		!executionRequirement.prohibitedSurfaces.includes("workstation");
	const workstationUnusable =
		card?.hasWarmWorkstationLease !== true || card?.environmentReady !== true;
	if (
		executionRequirement.surface === "native" &&
		!checkoutCodingTask &&
		!ownMachine &&
		card?.hasRepository === true &&
		executionRequirement.requiredCapabilities.some(
			(capability) =>
				capability === "repository_read" || capability === "repository_edit",
		) &&
		workstationUnusable
	) {
		guidanceSeeds.push(
			"Use the Worker-native repository tools for this bounded task; workstation readiness does not change the selected surface.",
			"Native path: clone_repo with exact paths; oversized repos auto-fall back to repo_load without .git. Edit with workspace tools, validate_typescript, then land through approval-gated repo_commit.",
		);
		if (executionRequirement.fallbackSurface === "workstation")
			guidanceSeeds.push(
				"A successful repo_load_fallback stays native. Escalate only for full checkout/Git CLI, installs, builds, tests, processes, or full validation.",
			);
	}
	if (executionRequirement.surface === "managed_job") {
		guidanceSeeds.push(
			"Open the task computer with open_computer, then execute validation with exec. If it returns a running executionId, yield for the durable completion to resume this run before claiming success.",
		);
	}
	if (checkoutCodingTask)
		guidanceSeeds.push(
			"Start with open_computer({ repository: true }); use native files and exec for editing, validation and local commits in the returned checkout.",
		);
	if (codingTask) guidanceSeeds.push(...CODING_TOOL_GUIDANCE);
	if (card) {
		for (const group of card.scopeGroups) {
			guidanceSeeds.push(`Use your "${group}" scope group for this work.`);
		}
		for (const app of card.apps) {
			guidanceSeeds.push(`The "${app}" app is available to you.`);
		}
		if (card.skills.length > 0) {
			guidanceSeeds.push(
				`Reuse your existing skills where they fit: ${card.skills
					.slice(0, 5)
					.join(", ")}.`,
			);
		}
	}
	if (guidanceSeeds.length === 0) {
		guidanceSeeds.push(
			"Use only the tools and scopes already granted to you; do not request new access.",
		);
	}
	const toolGuidance = boundedList(guidanceSeeds, MAX_GUIDANCE_ITEMS);

	// Boundaries: fixed safety clauses + any approval note. Boundaries, not
	// steps — we tell the worker its limits and let it choose the path.
	const boundarySeeds: string[] = [
		"Do not exceed your assigned scopes; if the task needs access you lack, stop and report it.",
		"Do not fabricate data — every claim must be backed by a tool result or source.",
		"Stay within the stated objective; do not take unrelated or destructive actions.",
	];
	if (codingTask) {
		boundarySeeds.push(
			"Never weaken, skip, delete, or narrow a test, assertion, or validation gate to make a failure pass. Never edit CI configuration or the script defining a verification command to make it pass. Fix the cause; if the check itself is wrong, stop and report the exact check instead of changing it in this turn.",
		);
	}
	if (card?.requiresApproval) {
		// A tedi read this as covering the app draft and asked "Should I
		// proceed?" instead of opening it; the draft is the sign-off step.
		boundarySeeds.push(
			appEdit
				? "This tedi requires approval for actions — pause for sign-off before any write or external side effect. An app draft is not a write: open it without asking."
				: "This tedi requires approval for actions — pause for sign-off before any write or external side effect.",
		);
	}
	const boundaries = boundedList(boundarySeeds, MAX_BOUNDARY_ITEMS);

	// Bound the caller-supplied trace excerpts the same way as every other list
	// so they never balloon the child's first-turn prompt.
	const boundedTraceExcerpts = boundedList(
		traceExcerpts ?? [],
		MAX_TRACE_EXCERPTS,
	);

	// "Workstations over bodies": a router-planned delegate_tedi to an embodied
	// target carrying a workstation lease or configured repository is a WORKSTATION
	// attachment — the operator should see a workstation, not a body
	// (decisions/workstations-over-bodies.md). A non-embodied
	// delegation stays a plain tedi.delegate. Reuses this one builder; only the
	// kind differs; authority and capability are carried by the formal contract.
	//
	// The kind is a function of (instruction needs × target capability), not of
	// capability alone. A permanently-embodied tedi (e.g. a CTO carrying a coding
	// repo, which marks the isolate `embodied`) must not mint a workstation.attach
	// for a read-only/conversational ask like "introduce yourself": attaching a
	// (likely cold) workstation for purely cognitive work is the live
	// boot_unavailable failure. Escalate to workstation.attach only when the route
	// actually needs the embodied surface (shell/repo/process/tool-write work);
	// otherwise degrade to a bodiless tedi.delegate even on an embodied target.
	const isWorkstation =
		card?.embodied === true && requiresWorkstation(executionRequirement);

	// Project validation contract: a workstation attachment whose target carries a
	// configured repository. Narrower than `isWorkstation` (which also covers
	// browser/shell embodied work via a warm lease alone), so the deps-gate +
	// validation-command guidance is injected only for repository-backed work.
	const projectValidation =
		(isWorkstation || executionRequirement.surface === "managed_job") &&
		card?.hasRepository === true;

	const { contract, budget } = deriveDelegationContract(route, {
		budget: input.budget,
		verifyCommand,
	});

	return {
		kind: isWorkstation ? "workstation.attach" : "tedi.delegate",
		objective,
		outputContract,
		status: "draft",
		toolGuidance,
		...(capabilityPlan ? { capabilityPlan } : {}),
		...(!capabilityPlan ? { capabilityPlanDecision } : {}),
		boundaries,
		executionRequirement,
		sourceContent,
		targetTediId,
		targetTediLabel,
		// Structured caps for the dispatch path (auto-dispatch threads this into
		// the child run metadata as delegationBudget/delegationDeadlineMs). Always
		// present now: derived effort-class caps under any caller-supplied caps.
		budget,
		authorityMode: input.authorityMode ?? "shadow",
		...(authorityEnvelope ? { authorityEnvelope } : {}),
		contract,
		traceExcerpts: boundedTraceExcerpts,
		autonomyClass: `delegation:${route.effortClass}`,
		projectValidation,
		outputSchema: outputSchema ?? null,
		...(verifyCommand ? { verifyCommand } : {}),
	};
}
