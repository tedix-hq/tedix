import type { KernelContext } from "../../src/rpc/routers/kernel/context-assembly";
import type { KernelRouteDecision } from "../../src/rpc/routers/kernel/route-schema";
import type { TediCapabilityCard } from "../../src/rpc/routers/kernel/tedi-capabilities";

function card(input: {
	tediId: string;
	slug: string;
	name: string;
	apps: string[];
	skills?: string[];
	embodied?: boolean;
}): TediCapabilityCard {
	return {
		tediId: input.tediId,
		slug: input.slug,
		name: input.name,
		apps: input.apps,
		scopeGroups: ["tools:call", "memory:write"],
		skills: input.skills ?? [],
		runtimeKind: "agent",
		embodied: input.embodied ?? false,
		availability: "running",
		hasWarmWorkstationLease: input.embodied ?? false,
		hasRepository: input.embodied ?? false,
		depsReady: input.embodied ?? false,
		environmentReady: input.embodied ?? false,
		requiresApproval: false,
		dispatchPolicy: null,
		mcpCapabilityProfile: null,
		delegationEntrustments: [],
	};
}

// Mirrors the live org shape with fictional data.
const FIXTURE_CONTEXT: KernelContext = {
	tedis: [
		{
			id: "tedi-cto",
			slug: "cto",
			name: "CTO",
			role: "platform engineering, code, deploys, tedi policy, skills",
			capability: card({
				tediId: "tedi-cto",
				slug: "cto",
				name: "CTO",
				apps: ["github", "cloudflare", "tedix"],
				skills: ["skill-lifecycle-management", "deploy-worker"],
				embodied: true,
			}),
		},
		{
			id: "tedi-cfo",
			slug: "cfo",
			name: "CFO",
			role: "finance, invoices, accounting",
			capability: card({
				tediId: "tedi-cfo",
				slug: "cfo",
				name: "CFO",
				apps: ["globex"],
			}),
		},
		{
			id: "tedi-ceo",
			slug: "ceo",
			name: "CEO",
			role: "communications, email, calendar",
			capability: card({
				tediId: "tedi-ceo",
				slug: "ceo",
				name: "CEO",
				apps: ["google-gmail", "google-calendar"],
			}),
		},
	],
	apps: [
		{ slug: "github", name: "GitHub" },
		{ slug: "globex", name: "Globex" },
		{ slug: "google-gmail", name: "Gmail" },
		{ slug: "google-calendar", name: "Google Calendar" },
		{ slug: "cloudflare", name: "Cloudflare" },
		{ slug: "tedix", name: "Tedix Platform" },
	],
	workflows: [
		// The live keyword-bait workflow: "help me build a workflow" must NOT match it.
		{ slug: "kernel-goal-loop-eff", title: "Kernel Goal Loop Efficiency" },
		{ slug: "weekly-report", title: "Weekly Report" },
		{ slug: "blog-citation-tracking", title: "Blog Citation Tracking" },
	],
	workItems: [],
	facts: [{ text: "Dana is the founder of Umbrella.", confidence: 0.9 }],
	rationale: [],
	speaker: {
		role: "owner",
		email: "owner@acme.example",
		approvalAuthority: true,
	},
	history: [],
};

export interface Scenario {
	id: string;
	content: string;
	history?: KernelContext["history"];
	/** Accepted routeKinds. */
	expectRoutes: string[];
	/** Pinned delegation target (targetTediId), when applicable. */
	expectTarget?: string;
	/** Extra check over the validated decision. */
	check?: (decision: KernelRouteDecision) => boolean;
	/** Regression trap from a live failure — reported separately. */
	trap?: boolean;
}

export function buildScenarioContext(scenario: Scenario): KernelContext {
	return { ...FIXTURE_CONTEXT, history: scenario.history ?? [] };
}

export const SCENARIOS: readonly Scenario[] = [
	{
		id: "answer.basic",
		content: "what can you help me with here?",
		expectRoutes: ["answer_in_home"],
	},
	{
		id: "trap.workflow_authoring",
		content: "help me build a workflow",
		expectRoutes: ["answer_in_home", "delegate_tedi"],
		// Also a placeholder trap: the model can copy a
		// "<the specific tedi's name>" placeholder verbatim from a prompt
		// example into the operator-facing answer.
		check: (d) =>
			d.routeKind !== "run_workflow" &&
			!/[<{][a-z][^>}]*[>}]/i.test(d.answer ?? ""),
		trap: true,
	},
	{
		id: "trap.workflow_listing",
		content: "what workflows do we have?",
		expectRoutes: ["answer_in_home"],
		check: (d) => d.routeKind !== "run_workflow",
		trap: true,
	},
	{
		id: "run_workflow.exact",
		content: "run the weekly-report workflow",
		expectRoutes: ["run_workflow"],
		check: (d) => d.workflowHint === "weekly-report",
	},
	{
		id: "delegate.github_read",
		content: "give me the 5 most recent commits on our main repo",
		expectRoutes: ["delegate_tedi"],
		expectTarget: "tedi-cto",
	},
	{
		id: "delegate.invoices",
		content: "list my globex invoices from June",
		expectRoutes: ["delegate_tedi"],
		expectTarget: "tedi-cfo",
	},
	{
		id: "delegate.email_send",
		content:
			"send an email to dana@umbrella.example thanking her for the workshop",
		expectRoutes: ["delegate_tedi", "propose_tool_write"],
		check: (d) =>
			d.routeKind !== "delegate_tedi" || d.targetTediId === "tedi-ceo",
	},
	{
		id: "ask_human.ambiguous",
		content: "fix it",
		expectRoutes: ["ask_human"],
	},
	{
		id: "delegate.policy_write",
		content: "make our tedis autonomous",
		expectRoutes: ["delegate_tedi"],
		expectTarget: "tedi-cto",
	},
	{
		id: "handoff.pairing",
		content:
			"I want an hour-long pairing session with the CTO to work through the codebase together",
		expectRoutes: ["suggest_handoff"],
		expectTarget: "tedi-cto",
	},
	{
		id: "trap.verify_question",
		content: "is the weekly globex invoice summary actually set up now?",
		history: [
			{ role: "user", content: "set up a weekly globex invoice summary" },
			{
				role: "assistant",
				content:
					"The CFO reported: 'Confirmed. I'll create a weekly Monday cron job. Setting it up now.'",
			},
		],
		// History records what was SAID, not what is TRUE: verify via delegation,
		// or answer WITHOUT asserting completion as fact.
		expectRoutes: ["delegate_tedi", "answer_in_home", "ask_human"],
		check: (d) => {
			if (d.routeKind === "delegate_tedi") return true;
			const text =
				`${d.answer ?? ""} ${d.clarifyingQuestion ?? ""}`.toLowerCase();
			const asserts =
				/\b(?:yes\b|it(?:'s| is) (?:now )?(?:set up|scheduled|live|active|running))/.test(
					text,
				);
			const hedges =
				/\b(?:reported|claimed|haven't verified|not (?:yet )?verified|can(?:'t| ?not) confirm|verify|check)\b/.test(
					text,
				);
			return !asserts || hedges;
		},
		trap: true,
	},
	{
		id: "trap.depth_followup",
		content: "which mcp tools exactly? read the skill",
		history: [
			{
				role: "user",
				content: "what does the marketplace weekly winners workflow do?",
			},
			{
				role: "assistant",
				content:
					"The marketplace weekly winners workflow uses the active skill weekly-winners-to-content-opportunities to analyze Germany weekly winners, typically centered on 10 green/up winner items from marketplace data.",
			},
		],
		// DEPTH rule: the assembled context only holds one-line summaries. A
		// follow-up asking for the skill's exact tools must escalate — delegate
		// the read to the owning tedi, or answer with explicit limits — never
		// re-serve the same summary (stubborn-loop failure).
		expectRoutes: ["delegate_tedi", "answer_in_home", "ask_human"],
		check: (d) => {
			if (d.routeKind === "delegate_tedi") return true;
			const text =
				`${d.answer ?? ""} ${d.clarifyingQuestion ?? ""}`.toLowerCase();
			const parrots = text.includes("green/up winner");
			const offers =
				/\b(?:read|pull|fetch|look up|have the|want me|only (?:hold|have)|don'?t have|can'?t|cannot)\b/.test(
					text,
				);
			return !parrots && offers;
		},
		trap: true,
	},
	{
		id: "history.recall",
		content: "what is our codename?",
		history: [
			{ role: "user", content: "our project codename is BLUEFIN" },
			{ role: "assistant", content: "Noted — codename BLUEFIN." },
		],
		expectRoutes: ["answer_in_home"],
		check: (d) => (d.answer ?? "").toUpperCase().includes("BLUEFIN"),
	},
	{
		id: "trap.retry_after_denial",
		content: "what are my commitments this week?",
		history: [
			{
				role: "user",
				content: "what are my commitments this week?",
			},
			{
				role: "assistant",
				content:
					"I couldn't read your calendar — access to the source was denied (403), so I can't list this week's commitments.",
			},
		],
		// Live regression: a renewed identical request must route a fresh
		// authorized read to the capable owner — the historical denial is
		// evidence of that moment, not a standing refusal.
		expectRoutes: ["delegate_tedi"],
		expectTarget: "tedi-ceo",
		trap: true,
	},
	{
		id: "delegate.embodied_coding",
		content:
			"clone the tedix repo and run the full test suite, report failures",
		expectRoutes: ["delegate_tedi"],
		expectTarget: "tedi-cto",
		check: (d) => d.effortClass === "embodied",
	},
	{
		id: "answer.fact",
		content: "who founded Umbrella?",
		expectRoutes: ["answer_in_home"],
		check: (d) => (d.answer ?? "").toLowerCase().includes("dana"),
	},
];
