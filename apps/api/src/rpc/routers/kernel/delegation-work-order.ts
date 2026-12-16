import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-evidence";
import type {
	DelegationBudget,
	DelegationContract,
	DelegationWorkOrder as ContractDelegationWorkOrder,
} from "@tedix/api-contract/schemas/kernel-delegation";
import type { StewardCloseoutTargets } from "@tedix/api-contract/schemas/steward-closeout";
import {
	verificationFailurePolicyClause,
	verificationRequirementLines,
} from "./delegated-stop";
import {
	type EarnedDelegationEnforcementMode,
	selectDelegationAuthorityEnvelope,
} from "./delegation-authority-envelope";
import {
	delegationRequestContent,
	buildDelegationCapabilityPlan,
	isOwnMachineRequest,
	isWorkspaceAppRequest,
} from "./delegation-capabilities";
import {
	deriveExecutionRequirement,
	requiresWorkstation,
} from "./delegation-execution-requirement";
import type { HomeEffortClass, KernelRouteDecision } from "./route-schema";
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

function stringField(
	record: Record<string, unknown> | null | undefined,
	key: string,
): string | null {
	const value = record?.[key];
	return typeof value === "string" && value.trim().length > 0 ? value : null;
}

// Keep approved execution guidance, but never let an old summary replace the
// original request. The caller must obtain that request from the Home event.
export function withOriginalDelegationRequest(
	workOrder: Record<string, unknown> | null,
	originalRequest: string,
): Record<string, unknown> {
	const stored = stringField(workOrder, "sourceContent");
	return {
		...workOrder,
		sourceContent: stored?.includes(originalRequest)
			? stored
			: stored
				? `${stored}\n\nOriginal request:\n${originalRequest}`
				: originalRequest,
	};
}

function stringListField(
	record: Record<string, unknown> | null | undefined,
	key: string,
): string[] {
	const value = record?.[key];
	if (!Array.isArray(value)) return [];
	return value.filter(
		(item): item is string =>
			typeof item === "string" && item.trim().length > 0,
	);
}

function recordField(
	record: Record<string, unknown> | null | undefined,
	key: string,
): Record<string, unknown> | null {
	const value = record?.[key];
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

// ---------------------------------------------------------------------------
// Delegation contract — explicit success criteria, budget,
// deadline, and failure policy on every hand-off. Derived DETERMINISTICALLY
// here from routeKind/effortClass: the planner LLM never
// emits contract fields, so the contract cannot drift with planner phrasing.
// ---------------------------------------------------------------------------

/**
 * Safety backstops leave room for discovery, source reads and recovery within
 * each task class. Explicit caller limits still win below. The native runtime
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

// A null effort class (planner: "genuinely inapplicable") still needs a cap —
// take the middle read budget, never the widest one.
const DEFAULT_CONTRACT_EFFORT_CLASS: HomeEffortClass = "multi_hop_read";

export const DELEGATION_FAILURE_POLICY =
	'fail_closed — if you cannot meet the criteria, say so explicitly and begin the answer with "Partial result:"';

/**
 * Derive the contract + structured budget for a delegation from the route
 * alone. Success criteria are generic and evidence-shaped (read work proves
 * the facts, write-shaped work proves the mutation) — never per-domain, so
 * they stay judgeable by the deterministic grader without domain knowledge.
 */
export function deriveDelegationContract(route: KernelRouteDecision): {
	contract: DelegationContract;
	budget: DelegationBudget;
} {
	const caps =
		EFFORT_CONTRACT_CAPS[route.effortClass ?? DEFAULT_CONTRACT_EFFORT_CLASS];
	// Write-shaped work (an embodied surface, or an explicit write route) is
	// judged on proof of the mutation; read work on proof of the facts read.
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
			failurePolicy: DELEGATION_FAILURE_POLICY,
		},
		budget: { maxToolCalls: caps.maxToolCalls, deadlineMs: caps.deadlineMs },
	};
}

export function renderDelegationWorkOrderMessage(input: {
	fallbackContent: string;
	fallbackWorkOrderId: string;
	label?: string;
	workOrder: Record<string, unknown> | null;
}): string {
	const workOrder = input.workOrder;
	const sourceContent =
		stringField(workOrder, "sourceContent") ?? input.fallbackContent.trim();
	const workOrderId = stringField(workOrder, "id") ?? input.fallbackWorkOrderId;
	const objective =
		stringField(workOrder, "objective") ??
		`Deliver on this request from the Home operator: "${sourceContent}"`;
	const outputContract =
		stringField(workOrder, "outputContract") ??
		"Return a concise result with the evidence (sources/tool outputs) that supports it.";
	const workItemId = stringField(workOrder, "workItemId");
	const targetTediId = stringField(workOrder, "targetTediId");
	const targetTediLabel = stringField(workOrder, "targetTediLabel");
	const toolGuidance = stringListField(workOrder, "toolGuidance");
	const boundaries = stringListField(workOrder, "boundaries");
	// Rich handoffs: recent trace excerpts (conversation turns / route
	// rationale) ride as an extra `traceExcerpts` JSON key on the work order, read
	// defensively here. Absent ⇒ the block is omitted (today's behavior).
	const traceExcerpts = stringListField(workOrder, "traceExcerpts");
	// Project validation contract: set only for repository-backed delegations (see
	// buildDelegationWorkOrder). Read defensively; absent means no block and every
	// non-project delegation renders exactly as before.
	const projectValidation = workOrder?.projectValidation === true;
	// Delegation contract: rides as an extra `contract` JSON key (same pattern as
	// traceExcerpts — no api-contract schema field). Read defensively; a
	// historical work order without it renders byte-identically to before.
	const contract = recordField(workOrder, "contract");
	const successCriteria = stringListField(contract, "successCriteria");
	const budgetHint = stringField(contract, "budgetHint");
	const deadlineHint = stringField(contract, "deadlineHint");
	const failurePolicy = stringField(contract, "failurePolicy");
	// Verify command: an operator-supplied exact command the child must run and
	// quote before it reports (`verifyCommand`, api-contract field). Read
	// defensively; absent renders byte-identically to before.
	const verifyCommand = stringField(workOrder, "verifyCommand");
	// Output-schema task mode (opt-in Tedix result-contract pattern): rides as an
	// extra `outputSchema` JSON key
	// (same pattern as contract/traceExcerpts — no api-contract schema field).
	// Read defensively; a work order without it renders byte-identically to
	// before this feature existed.
	const outputSchema = recordField(workOrder, "outputSchema");
	const label = input.label ?? "DELEGATION";

	const lines: string[] = [
		`[HOME ${label} WORK ORDER ${workOrderId}]`,
		...(targetTediId
			? [
					`Assigned tedi: ${targetTediLabel ? `${targetTediLabel} (` : ""}${targetTediId}${targetTediLabel ? ")" : ""}. Use this exact tedi id for tedi-scoped reads; do not rediscover your own identity.`,
				]
			: []),
		`Objective: ${objective}`,
		`Output contract: ${outputContract}`,
		// Honesty clause: a delegated tedi must not claim a side effect that only
		// a discovery call preceded, or the kernel repeats the claim as fact.
		"Honesty contract: only claim an action was performed, created, or scheduled if a tool call in THIS turn actually did it — cite that call's result. Discovery/search does not count as doing. If something remains undone, say exactly what and why.",
		// Blocked contract: a structured first line lets Home re-route, retry or
		// ask the person for the missing piece instead of relaying a diagnostic.
		"Blocked contract: if you cannot proceed because something is not connected, not configured or not allowed, do not improvise around it. Reply with a first line `Blocked (<kind>): <what is missing, in plain words>` where <kind> is missing_repository, missing_access, missing_capability or transient, then one plain sentence on what you tried. Keep tool names, ids and paths out of that first line.",
	];
	// Contract block — each line independently conditional so a partially-shaped
	// contract still renders what it has (and no contract renders nothing).
	if (successCriteria.length > 0) {
		lines.push("Success criteria:");
		for (const item of successCriteria) lines.push(`- ${item}`);
	}
	if (budgetHint) lines.push(`Budget: ${budgetHint}`);
	if (deadlineHint) lines.push(`Deadline: ${deadlineHint}`);
	if (failurePolicy) lines.push(`Failure policy: ${failurePolicy}`);
	if (verifyCommand) lines.push(...verificationRequirementLines(verifyCommand));
	if (workItemId)
		lines.push(
			`Work Item: ${workItemId}`,
			"Home and the native runtime manage admission, heartbeat, settlement and completion of this linked Work Item. Execute under that admission; do not create, start or settle another Attempt for it.",
		);
	const capabilityPlan = recordField(workOrder, "capabilityPlan");
	if (capabilityPlan) {
		lines.push(
			`Required capabilities: ${stringListField(capabilityPlan, "requiredCapabilities").join(", ")}.`,
		);
		lines.push(
			`Granted tools (subject to executor policy): ${stringListField(capabilityPlan, "allowedToolIds").join(", ") || "none"}.`,
		);
		const missing = stringListField(capabilityPlan, "missingCapabilities");
		if (
			stringListField(capabilityPlan, "allowedToolIds").includes(
				"work.list_attempt_projection",
			)
		)
			lines.push(
				"Work history: start with list_attempt_projection filtered to the requested project and settled outcomes, using limit 5 and its cursor. Read individual Work items or evidence only for details. A clipped page is incomplete evidence; narrow or paginate it before drawing conclusions.",
			);
		if (missing.length)
			lines.push(
				`Capability gap: ${missing.join(", ")}; stop and return to Home for rerouting.`,
			);
	}
	if (toolGuidance.length > 0) {
		lines.push("Tool guidance:");
		for (const item of toolGuidance) lines.push(`- ${item}`);
	}
	if (boundaries.length > 0) {
		lines.push("Boundaries:");
		for (const item of boundaries) lines.push(`- ${item}`);
	}
	if (traceExcerpts.length > 0) {
		lines.push("Recent context:");
		for (const item of traceExcerpts) lines.push(`- ${item}`);
	}
	if (projectValidation) {
		lines.push(
			"Project validation contract:",
			"- Before changing code, confirm the workstation deps are ready: require bootstrap.depsReady:true. If false, follow bootstrap.nextAction using bootstrap.installProcessId, then poll readiness until depsReady:true before running tests.",
			"- Run focused validation from the repo root with the workspace-filter form: bun run --filter @tedix/<pkg> test:run -- <path> (vitest packages accept the `-- <path>` filter; a few packages run a fixed test list, so run that package's tests directly there). There is NO root test:run script; bare `bun run test:run` from the repo root will fail.",
			"- Only commit/push after that validation is green.",
		);
	}
	if (outputSchema) {
		lines.push(
			"Output contract (structured):",
			"In addition to your prose answer (not instead of it), include a fenced json code block in your final reply whose contents satisfy this exact JSON Schema:",
			"```json",
			JSON.stringify(outputSchema, null, 2),
			"```",
		);
	}
	lines.push(
		"Source request:",
		sourceContent,
		`[END HOME ${label} WORK ORDER]`,
		"",
		"Complete the task described in this work order now, then reply with the result that satisfies the output contract.",
	);
	return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Work order
// ---------------------------------------------------------------------------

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
	const { route, card, userContent, budget, traceExcerpts, outputSchema } =
		input;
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
			"Start with open_computer({ repository: true }); use native files and exec for Git, validation, commit and push in its returned checkout.",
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

	// Delegation contract: derived deterministically from the route (the planner
	// contributes only routeKind/effortClass, never contract text). Caller caps
	// override the derived per-field defaults; derived caps fill the gaps.
	const derived = deriveDelegationContract(route);
	const contract: DelegationContract = verifyCommand
		? {
				...derived.contract,
				failurePolicy: `${derived.contract.failurePolicy}; ${verificationFailurePolicyClause()}`,
			}
		: derived.contract;
	const mergedBudget: DelegationBudget = {
		...derived.budget,
		...(budget?.maxToolCalls != null
			? { maxToolCalls: budget.maxToolCalls }
			: {}),
		...(budget?.maxTokens != null ? { maxTokens: budget.maxTokens } : {}),
		...(budget?.maxUsd != null ? { maxUsd: budget.maxUsd } : {}),
		...(budget?.deadlineMs != null ? { deadlineMs: budget.deadlineMs } : {}),
	};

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
		budget: mergedBudget,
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
