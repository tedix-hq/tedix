import { describe, expect, it } from "vite-plus/test";
import {
	assignmentIsWriteBearing,
	serializedFanOutChainEdges,
	shouldSerializeFanOut,
} from "./delegation-fan-out";
import {
	buildDelegationWorkOrder,
	deriveDelegationContract,
	renderDelegationWorkOrderMessage,
} from "./delegation-work-order";
import {
	classifyDelegationFailure,
	decideDelegationDispatch,
	MAX_DELEGATION_DEPTH,
} from "./delegation-dispatch";
import { deriveExecutionRequirement } from "./delegation-execution-requirement";
import { hasMatchingDelegationEntrustment } from "./delegation-authority-envelope";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

describe("task-scoped earned delegation", () => {
	it.each([
		"Read-only check of your identity and live MCP connection status.",
		"Review current connections and summarize their authentication status.",
		"Inspect the billing balance and explain remaining capacity.",
	])(
		"does not infer repository access from an informational request: %s",
		(userContent) => {
			const order = buildDelegationWorkOrder({
				route: makeRoute(),
				card: makeCard({ hasRepository: true, hasWarmWorkstationLease: false }),
				userContent,
			});
			expect(order.executionRequirement.requiredCapabilities).not.toContain(
				"repository_read",
			);
			expect(order.toolGuidance.join("\n")).not.toContain("clone_repo");
		},
	);

	it("matches the concrete task family, risk, environment, tools, and constraints", () => {
		const route = makeRoute({
			risk: "medium",
			targetActivityId: "invoice-read",
			plannedToolIds: ["globex_tedix.list_invoices"],
			toolIntent: null,
		});
		const card = makeCard({
			delegationEntrustments: [
				{
					grantId: "grant-invoice-read",
					grantRevision: 3,
					decisionId: "decision-invoice-read",
					activityId: "invoice-read",
					activityVersion: 2,
					expiresAt: null,
					level: "autonomous",
					taskFamily: "globex.invoices.list",
					riskLevel: "medium",
					actionPatterns: ["kernel.receive_delegation"],
					activityToolIds: ["globex_tedix.list_invoices"],
					scope: {
						actions: ["kernel.receive_delegation"],
						toolIds: ["globex_tedix.list_invoices"],
						environments: ["production"],
						spendPermission: "none",
						budgetPolicyId: null,
						constraints: {
							routeKinds: ["delegate_tedi"],
							effortClasses: ["multi_hop_read"],
							maximumRisk: "medium",
						},
					},
				},
			],
		});
		expect(
			hasMatchingDelegationEntrustment({
				card,
				route,
				environment: "production",
			}),
		).toBe(true);
		const workOrder = buildDelegationWorkOrder({
			route,
			card,
			userContent: "List the latest invoices",
			executionEnvironment: "production",
			authorityMode: "enforce",
		});
		expect(route.toolIntent).toBeNull();
		expect(workOrder.authorityMode).toBe("enforce");
		expect(workOrder.authorityEnvelope).toEqual({
			version: "earned-delegation.v1",
			grantId: "grant-invoice-read",
			grantRevision: 3,
			decisionId: "decision-invoice-read",
			activityId: "invoice-read",
			activityVersion: 2,
			taskFamily: "globex.invoices.list",
			riskLevel: "medium",
			environment: "production",
			allowedToolIds: ["globex_tedix.list_invoices"],
			expiresAt: null,
		});
	});

	it.each([
		["risk", makeRoute({ risk: "high" }), "production"],
		["environment", makeRoute(), "staging"],
		["activity", makeRoute({ targetActivityId: "other" }), "production"],
	])("rejects a %s scope escape", (_label, route, environment) => {
		expect(
			hasMatchingDelegationEntrustment({
				card: makeCard(),
				route,
				environment,
			}),
		).toBe(false);
	});

	it("preserves existing dispatch in explicit shadow mode while exposing the miss", () => {
		const decision = decideDelegationDispatch({
			route: makeRoute(),
			card: makeCard({ delegationEntrustments: [] }),
			speaker: { approvalAuthority: true },
			earnedDelegationEnforcement: "shadow",
		});
		expect(decision.mode).toBe("auto");
		expect(decision.earnedDelegationShadow).toBe(true);
		// The miss is recorded, never smuggled into the text an operator reads.
		expect(decision.reason).not.toContain("earned-delegation-shadow");
	});
	it("matches a URL capability ceiling against the exact expiring grant", () => {
		const route = makeRoute({ plannedToolIds: [] });
		const card = makeCard();
		const grant = card.delegationEntrustments[0]!;
		grant.activityToolIds = ["browser_markdown", "browser_read_result"];
		grant.scope.toolIds = [...grant.activityToolIds];
		const build = () =>
			buildDelegationWorkOrder({
				route,
				card,
				userContent: "TLDR https://example.com/article",
				authorityMode: "enforce",
				executionEnvironment: "production",
			});
		expect(build().authorityEnvelope?.allowedToolIds).toEqual(
			grant.activityToolIds,
		);
		grant.scope.toolIds = ["browser_markdown"];
		expect(build().authorityEnvelope).toBeUndefined();
		grant.scope.toolIds = [...grant.activityToolIds];
		grant.expiresAt = "2020-01-01T00:00:00Z";
		expect(build().authorityEnvelope).toBeUndefined();
	});
});

function makeRoute(
	overrides: Partial<KernelRouteDecision> = {},
): KernelRouteDecision {
	return {
		routeKind: "delegate_tedi",
		rationale: "This is a billing question and the finance tedi owns globex.",
		risk: "medium",
		confidence: 0.8,
		effortClass: "multi_hop_read",
		answer: null,
		targetTediId: "tedi-123",
		targetTediLabel: "Finance Tedi",
		targetActivityId: "activity-1",
		plannedToolIds: [],
		toolIntent: null,
		workflowHint: null,
		clarifyingQuestion: null,
		evidenceExpectation: null,
		...overrides,
	};
}

function makeCard(
	overrides: Partial<TediCapabilityCard> = {},
): TediCapabilityCard {
	return {
		tediId: "tedi-123",
		slug: "finance",
		name: "Finance Tedi",
		apps: ["globex", "gmail"],
		scopeGroups: ["finance.read", "finance.write"],
		skills: ["reconcile-invoices", "chase-payments"],
		runtimeKind: "agent",
		embodied: true,
		availability: "running",
		hasWarmWorkstationLease: false,
		hasRepository: false,
		depsReady: true,
		environmentReady: true,
		requiresApproval: false,
		delegationEntrustments: [
			{
				grantId: "grant-1",
				grantRevision: 1,
				decisionId: "decision-1",
				activityId: "activity-1",
				activityVersion: 1,
				expiresAt: null,
				level: "autonomous",
				taskFamily: "multi_hop_read",
				riskLevel: "medium",
				actionPatterns: ["kernel.receive_delegation"],
				activityToolIds: [],
				scope: {
					actions: ["kernel.receive_delegation"],
					toolIds: [],
					environments: ["production"],
					spendPermission: "none",
					budgetPolicyId: null,
					constraints: {},
				},
			},
		],
		dispatchPolicy: null,
		mcpCapabilityProfile: "finance",
		...overrides,
	};
}

describe("buildDelegationWorkOrder", () => {
	it.each([
		"https://news.globex.example/article/predictions\n\ntldr",
		"Read and summarize the article from our previous message",
	])("preserves native page reading with no MCP entrustment: %s", (source) => {
		const workOrder = buildDelegationWorkOrder({
			route: makeRoute({ targetActivityId: null, plannedToolIds: [] }),
			card: makeCard({
				delegationEntrustments: [],
				scopeGroups: Array.from({ length: 12 }, (_, i) => `scope-${i}`),
			}),
			userContent: source,
		});
		expect(workOrder.authorityEnvelope).toBeUndefined();
		expect(workOrder.executionRequirement?.surface).toBe("native");
		const rendered = renderDelegationWorkOrderMessage({
			workOrder: workOrder as unknown as Record<string, unknown>,
			fallbackContent: "",
			fallbackWorkOrderId: "globex-page-read",
		});
		expect(rendered).toContain("browser_markdown({ url }) before summarizing");
		expect(rendered).toContain("not a tool-free instruction");
		expect(rendered).toContain(
			"browser approval, hostname, budget and delegation limits still apply",
		);
		expect(workOrder.sourceContent).toBe(source);
	});

	it("renders the full accepted request including trailing acceptance constraints", () => {
		const source = `  Original task
${"Detailed context. ".repeat(250)}
Acceptance: preserve the independent oracle and both merge parents.
  `;
		const workOrder = buildDelegationWorkOrder({
			route: makeRoute(),
			card: null,
			userContent: source,
		});
		expect(workOrder.sourceContent).toBe(source);
		const rendered = renderDelegationWorkOrderMessage({
			workOrder: workOrder as unknown as Record<string, unknown>,
			fallbackContent: "not the canonical task",
			fallbackWorkOrderId: "task",
		});
		expect(rendered).toContain(`Assigned tedi: Finance Tedi (tedi-123)`);
		expect(rendered).toContain(`Source request:
${source}
[END HOME DELEGATION WORK ORDER]`);
		expect(workOrder.objective.length).toBeLessThanOrEqual(600);
	});

	it("routes bounded test execution through a managed job instead of attaching an interactive workstation", () => {
		const wo = buildDelegationWorkOrder({
			route: makeRoute({ effortClass: "embodied" }),
			card: makeCard({ embodied: true }),
			userContent: "run the smoke tests",
		});
		expect(wo.kind).toBe("tedi.delegate");
		expect(wo.executionRequirement.surface).toBe("managed_job");
		expect(wo.toolGuidance.join("\n")).toContain("exec");
	});

	it("retains scratch editing when workstation use is explicitly prohibited", () => {
		const wo = buildDelegationWorkOrder({
			route: makeRoute(),
			card: makeCard({
				embodied: true,
				hasRepository: true,
				hasWarmWorkstationLease: false,
				environmentReady: false,
			}),
			userContent: "apply the one-line config change",
			executionRequirement: {
				surface: "native",
				requiredCapabilities: ["repository_read", "repository_edit"],
				reason: "bounded repository work",
				fallbackSurface: "workstation",
				prohibitedSurfaces: ["workstation"],
				satisfiable: true,
			},
		});
		expect(wo.toolGuidance.join("\n")).toContain(
			"Worker-native repository tools",
		);
	});

	it("DEGRADES to tedi.delegate for an EMBODIED target on a read-only route (needs-aware)", () => {
		// The CTO case: a permanently-embodied tedi (configured repository) asked a
		// conversational / read-only question ("introduce yourself"). The kind is a
		// function of (needs × capability): no embodied surface is needed, so the
		// work order must not mint a workstation attachment.
		const wo = buildDelegationWorkOrder({
			route: makeRoute({ effortClass: "multi_hop_read" }),
			card: makeCard({
				runtimeKind: "agent",
				embodied: true,
				hasWarmWorkstationLease: false,
			}),
			userContent: "introduce yourself",
		});
		expect(wo.kind).toBe("tedi.delegate");
		expect(wo.executionRequirement.surface).toBe("native");
	});

	it("keeps bounded repository reads native even when the planner assigns an embodied budget", () => {
		const route = makeRoute({ effortClass: "embodied" });
		const requirement = deriveExecutionRequirement(
			"Read package.json and README.md with native repository tools; do not request a workstation",
			route,
		);
		const wo = buildDelegationWorkOrder({
			route,
			card: makeCard({ embodied: true, hasWarmWorkstationLease: false }),
			userContent:
				"Read package.json and README.md with native repository tools; do not request a workstation",
			executionRequirement: requirement,
		});
		expect(requirement.surface).toBe("native");
		expect(wo.kind).toBe("tedi.delegate");
		expect(wo.executionRequirement.requiredCapabilities).toContain(
			"repository_read",
		);
	});

	it("sends a request for the person's own Mac to the machine tools, not a cloud computer", () => {
		const route = makeRoute({ effortClass: "embodied" });
		const content =
			"On my Mac, run the full test suite in ~/Documents/GitHub/tedix and tell me the result";
		const wo = buildDelegationWorkOrder({
			route,
			card: makeCard({ embodied: true, hasWarmWorkstationLease: true }),
			userContent: content,
		});
		expect(wo.kind).toBe("tedi.delegate");
		expect(wo.executionRequirement.surface).toBe("native");
		expect(wo.capabilityPlan).toBeUndefined();
		expect(wo.toolGuidance.join(" ")).toContain("run_machine_command");
		expect(wo.toolGuidance.join(" ")).not.toContain("open_computer({");
	});

	it("requires a workstation for explicit shell, install, and full-test work", () => {
		const requirement = deriveExecutionRequirement(
			"Install dependencies and run the full test suite in the shell",
			makeRoute({ effortClass: "multi_hop_read" }),
		);
		expect(requirement).toMatchObject({
			surface: "workstation",
			requiredCapabilities: ["dependency_install", "tests", "process"],
		});
	});

	it.each([
		"Prepare an invoice draft for the bounded Weekly Winners test. Do not send it.",
		"Review the results of a marketing test and return a draft summary.",
	])(
		"does not turn a business experiment into a software test job: %s",
		(content) => {
			expect(deriveExecutionRequirement(content, makeRoute())).toMatchObject({
				surface: "native",
				requiredCapabilities: [],
			});
		},
	);

	it("does not require a workstation lease for a bounded software build job", () => {
		const route = makeRoute({ effortClass: "fan_out", risk: "medium" });
		const requirement = deriveExecutionRequirement(
			"Run the production build",
			route,
		);
		expect(requirement).toMatchObject({
			surface: "managed_job",
			requiredCapabilities: ["build"],
		});
		expect(
			decideDelegationDispatch({
				route,
				card: makeCard({ embodied: false }),
				executionRequirement: requirement,
				speaker: { approvalAuthority: true },
			}),
		).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	it("does not confuse discussion of CLI or coding-agent docs with execution", () => {
		const requirement = deriveExecutionRequirement(
			"Review the CLI and Codex documentation and summarize the configuration",
			makeRoute({ effortClass: "multi_hop_read" }),
		);
		expect(requirement.surface).toBe("native");
	});

	it("does not promote explicitly prohibited actions into required capabilities", () => {
		const requirement = deriveExecutionRequirement(
			"Without modifying files, committing, or deploying, run the focused typecheck in the Tedix repository",
			makeRoute({ effortClass: "embodied" }),
		);
		expect(requirement).toMatchObject({
			surface: "managed_job",
			requiredCapabilities: ["typecheck", "repository_read"],
		});
		expect(requirement.requiredCapabilities).not.toContain("deploy");
		expect(requirement.requiredCapabilities).not.toContain("repository_edit");
	});

	it("keeps typed workstation job tools on the managed-job surface", () => {
		const requirement = deriveExecutionRequirement(
			"Run the focused typecheck through a durable managed job and poll to terminal evidence",
			makeRoute({
				effortClass: "embodied",
				plannedToolIds: ["exec", "read_execution"],
			}),
		);
		expect(requirement).toMatchObject({
			surface: "managed_job",
			requiredCapabilities: ["typecheck", "data"],
		});
	});

	it("routes bounded data analysis through a managed job", () => {
		const requirement = deriveExecutionRequirement(
			"Analyze this large dataset and return statistical analysis",
			makeRoute({ effortClass: "multi_hop_read" }),
		);
		expect(requirement).toMatchObject({
			surface: "managed_job",
			requiredCapabilities: ["data"],
			satisfiable: true,
		});
	});

	it("does not turn workstation_status into an interactive process requirement", () => {
		const requirement = deriveExecutionRequirement(
			"Check the current state",
			makeRoute({
				effortClass: "multi_hop_read",
				plannedToolIds: ["workstation_status"],
			}),
		);
		expect(requirement.surface).toBe("native");
		expect(requirement.requiredCapabilities).not.toContain("process");
	});

	it("blocks contradictory native-only execution requirements", () => {
		const route = makeRoute({ effortClass: "embodied", risk: "low" });
		const requirement = deriveExecutionRequirement(
			"Run the full test suite but don’t use a workstation",
			route,
		);
		expect(requirement).toMatchObject({
			surface: "native",
			prohibitedSurfaces: ["managed_job", "workstation"],
			satisfiable: false,
		});
		expect(
			decideDelegationDispatch({
				route,
				card: makeCard(),
				executionRequirement: requirement,
				speaker: { approvalAuthority: true },
			}),
		).toMatchObject({ canAutoDispatch: false, mode: "blocked" });
	});

	it("names the oversize-repo clone signal as a typed workstation escape hatch (Codex #4)", () => {
		const requirement = deriveExecutionRequirement(
			"Review the repo and make a small edit to the config",
			makeRoute({ effortClass: "multi_hop_read" }),
		);
		expect(requirement.surface).toBe("native");
		expect(requirement.fallbackSurface).toBe("workstation");
	});

	it.each([
		{ maxToolCalls: 2, maxTokens: 800, maxUsd: 1 },
		{ deadlineMs: 60_000 },
	])("preserves caller caps and fills omitted caps (%j)", (budget) => {
		const route = makeRoute();
		const wo = buildDelegationWorkOrder({
			route,
			card: makeCard(),
			userContent: "Audit last quarter's invoices",
			budget,
		});
		expect(wo.budget).toEqual({
			...deriveDelegationContract(route).budget,
			...budget,
		});
	});

	// --- Rich handoffs: trace excerpts ---

	it("clamps, dedupes, and caps trace excerpts at 4", () => {
		const huge = "x".repeat(5000);
		const wo = buildDelegationWorkOrder({
			route: makeRoute(),
			card: makeCard(),
			userContent: "anything",
			traceExcerpts: [
				huge,
				"line a",
				"line a", // duplicate — dropped
				"line b",
				"line c",
				"line d", // 5th distinct (after huge) — dropped by the cap of 4
				"line e",
			],
		});
		expect(wo.traceExcerpts).toBeDefined();
		const excerpts = wo.traceExcerpts ?? [];
		expect(excerpts.length).toBeLessThanOrEqual(4);
		// per-item clamp to MAX_ITEM_LEN (200)
		for (const item of excerpts) expect(item.length).toBeLessThanOrEqual(200);
		// dedupe: "line a" appears at most once
		expect(excerpts.filter((e) => e === "line a").length).toBeLessThanOrEqual(
			1,
		);
		// first (huge) item is clamped, not dropped
		expect(excerpts[0].length).toBe(200);
	});

	it("bounds summaries and guidance while retaining the complete source request", () => {
		const huge = "x".repeat(5000);
		const wo = buildDelegationWorkOrder({
			route: makeRoute({ rationale: huge, evidenceExpectation: huge }),
			card: makeCard({
				scopeGroups: Array.from({ length: 50 }, (_, i) => `scope-${i}`),
				apps: Array.from({ length: 50 }, (_, i) => `app-${i}`),
			}),
			userContent: huge,
		});
		expect(wo.objective.length).toBeLessThanOrEqual(600);
		expect(wo.outputContract.length).toBeLessThanOrEqual(400);
		expect(wo.sourceContent).toBe(huge);
		expect(wo.targetTediLabel.length).toBeLessThanOrEqual(200);
		expect(wo.toolGuidance.length).toBeLessThanOrEqual(8);
		expect(wo.boundaries.length).toBeLessThanOrEqual(8);
		for (const item of [...wo.toolGuidance, ...wo.boundaries]) {
			expect(item.length).toBeLessThanOrEqual(200);
		}
	});
});

describe("outputSchema task mode (opt-in Tedix result-contract pattern)", () => {
	const schema = {
		type: "object",
		required: ["status"],
		properties: { status: { type: "string", enum: ["ok", "partial"] } },
	};

	it("end-to-end: a work order built WITH an outputSchema renders the block", () => {
		const wo = buildDelegationWorkOrder({
			route: makeRoute(),
			card: makeCard(),
			userContent: "Which invoices are overdue?",
			outputSchema: schema,
		});
		const rendered = renderDelegationWorkOrderMessage({
			workOrder: wo as unknown as Record<string, unknown>,
			fallbackContent: "Which invoices are overdue?",
			fallbackWorkOrderId: "run-1:auto:tedi-123",
		});
		expect(rendered).toContain("Output contract (structured):");
		const json = rendered.match(/```json\n([\s\S]+?)\n```/)?.[1];
		expect(JSON.parse(json ?? "null")).toEqual(schema);
	});
});

describe("coding validation contract", () => {
	it.each([
		{
			userContent: "fix the routing bug and run the tests",
			effortClass: "embodied",
			hasRepository: true,
			projectValidation: true,
		},
		{
			userContent: "open the dashboard and screenshot it",
			effortClass: "embodied",
			hasRepository: false,
			projectValidation: false,
		},
		{
			userContent: "introduce yourself",
			effortClass: "multi_hop_read",
			hasRepository: true,
			projectValidation: false,
		},
	] as const)(
		"sets and renders project validation as $projectValidation for $userContent",
		({ userContent, effortClass, hasRepository, projectValidation }) => {
			const wo = buildDelegationWorkOrder({
				route: makeRoute({ effortClass }),
				card: makeCard({ hasRepository }),
				userContent,
			});
			expect(wo.projectValidation).toBe(projectValidation);
			const rendered = renderDelegationWorkOrderMessage({
				workOrder: wo as unknown as Record<string, unknown>,
				fallbackContent: userContent,
				fallbackWorkOrderId: "run-1:auto:tedi-123",
			});
			if (projectValidation) {
				expect(rendered).toContain("Project validation contract:");
				expect(rendered).toContain("bun run --filter @tedix/<pkg> test:run");
				expect(rendered).toContain(
					"Only commit/push after that validation is green.",
				);
			} else {
				expect(rendered).not.toContain("Project validation contract:");
			}
		},
	);
});

describe("decideDelegationDispatch", () => {
	const AUTHORIZED_SPEAKER = { approvalAuthority: true };

	it("does not gate a native repository task on workstation warmth", () => {
		const route = makeRoute({ effortClass: "embodied", risk: "low" });
		const d = decideDelegationDispatch({
			route,
			card: makeCard({
				embodied: true,
				hasWarmWorkstationLease: false,
				availability: "running",
			}),
			executionRequirement: deriveExecutionRequirement(
				"Review and update a small documentation file using native workspace tools only",
				route,
			),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({ canAutoDispatch: true, mode: "auto" });
	});

	it.each(["low", "medium"] as const)(
		"auto-dispatches an authorized %s-risk route",
		(risk) => {
			const d = decideDelegationDispatch({
				route: makeRoute({ risk }),
				card: makeCard(),
				speaker: AUTHORIZED_SPEAKER,
			});
			expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
		},
	);

	// Delegation depth bound.
	it("blocks a delegation whose chain depth reaches MAX_DELEGATION_DEPTH", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED_SPEAKER,
			delegationDepth: MAX_DELEGATION_DEPTH,
		});
		expect(d).toMatchObject({
			canAutoDispatch: false,
			mode: "blocked",
			failure: { category: "policy", retryable: false },
		});
		expect(d.reason).toContain("exceeds the maximum chain depth");
	});

	it("allows a delegation one hop under the depth ceiling", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED_SPEAKER,
			delegationDepth: MAX_DELEGATION_DEPTH - 1,
		});
		expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	it("holds a gated NON-embodied target before waking it", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard({
				runtimeKind: "agent",
				embodied: false,
				availability: "sleeping",
				requiresApproval: true,
			}),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({ mode: "needs_approval", canAutoDispatch: false });
		expect(d.reason).toContain("not active");
	});

	it("auto-wakes an autonomous target for an in-scope low-risk cognitive turn", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard({
				runtimeKind: "agent",
				embodied: false,
				availability: "standby",
				requiresApproval: false,
			}),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	it("still holds a high-risk route when its autonomous target is in standby", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "high" }),
			card: makeCard({ availability: "standby", requiresApproval: false }),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({ mode: "needs_approval", canAutoDispatch: false });
		expect(d.reason).toContain("high risk");
	});

	// Its Work is rated high at acceptance. An owner approves by asking; an
	// agent on standing policy cannot, and dispatching would fail admission.
	it("holds wording that makes the Work high risk when an agent asks on standing policy", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "medium" }),
			card: makeCard({ requiresApproval: false }),
			speaker: { approvalAuthority: false, policyDelegationAuthority: true },
			gating: { org: { autonomy: { version: 1, maxRisk: "medium" } } },
			workOrderContent: "Draft the fictional invoice for the sample order",
		});
		expect(d).toMatchObject({
			mode: "needs_approval",
			approvalRoute: "agent",
			canAutoDispatch: false,
		});
		expect(d.reason).toContain("high risk");
	});

	it.each([
		["Verify billing.get_agent_usage for the CTO tedi and report it", "auto"],
		[
			"Call billing.update_plan to move globex to the team plan",
			"needs_approval",
		],
		["Change the billing plan for globex", "needs_approval"],
	])(
		"rates an agent ask by its action, not a read tool name: %s",
		(workOrderContent, mode) => {
			const d = decideDelegationDispatch({
				route: makeRoute({ risk: "low" }),
				card: makeCard({ requiresApproval: false }),
				speaker: { approvalAuthority: false, policyDelegationAuthority: true },
				gating: { org: { autonomy: { version: 1, maxRisk: "medium" } } },
				workOrderContent,
			});
			expect(d.mode).toBe(mode);
		},
	);

	it("HOLDS (not boot_unavailable) an embodied-effort route to a 'standby' Agents-runtime target without autonomy", () => {
		// Standby is the default tier of an Agents-runtime tedi; its Durable
		// Object wakes on the dispatched message. Without standing autonomy the
		// wake still needs a human decision, but it is not a refusal.
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low", effortClass: "embodied" }),
			card: makeCard({
				runtimeKind: "agent",
				embodied: true,
				availability: "standby",
			}),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({
			mode: "needs_approval",
			approvalRoute: "human",
			canAutoDispatch: false,
		});
	});

	it("a read-only route to a SLEEPING autonomous embodied target wakes for a cognitive turn", () => {
		// Same needs-aware path, but the body is asleep: the embodied-route refusal
		// no longer fires, and the autonomous cognitive target may wake itself.
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low", effortClass: "multi_hop_read" }),
			card: makeCard({ embodied: true, availability: "sleeping" }),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d.mode).not.toBe("boot_unavailable");
		expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	it("blocks an embodied route to a tedi without body/workstation capability instead of asking a person", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low", effortClass: "embodied" }),
			card: makeCard({ runtimeKind: "agent", embodied: false }),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({ mode: "blocked", canAutoDispatch: false });
		expect(d.approvalRoute).toBeUndefined();
		expect(d.reason).toContain("capability gap");
	});

	describe('session allow ("Always allow this session")', () => {
		const session = { effect: "allow" as const, reason: "operator allowed" };

		it("clears the soft hold a one-off approval would have cleared", () => {
			const held = decideDelegationDispatch({
				route: makeRoute({ risk: "low" }),
				card: makeCard({ availability: "stopped", requiresApproval: true }),
				speaker: AUTHORIZED_SPEAKER,
			});
			expect(held).toMatchObject({ mode: "needs_approval" });
			const allowed = decideDelegationDispatch({
				route: makeRoute({ risk: "low" }),
				card: makeCard({ availability: "stopped", requiresApproval: true }),
				speaker: AUTHORIZED_SPEAKER,
				gating: { session },
			});
			expect(allowed).toMatchObject({ mode: "auto", canAutoDispatch: true });
		});

		it.each([
			[
				"a target with no grants",
				{ card: makeCard({ scopeGroups: [] }), gating: { session } },
			],
			[
				"a speaker without approval authority",
				{ speaker: { approvalAuthority: false }, gating: { session } },
			],
			[
				"a human-reserved action",
				{
					workOrderContent: "Wire the money to the supplier today",
					gating: { session },
				},
			],
		])("never clears %s", (_label, overrides) => {
			const d = decideDelegationDispatch({
				route: makeRoute({ risk: "low" }),
				card: makeCard(),
				speaker: AUTHORIZED_SPEAKER,
				...overrides,
			});
			expect(d).toMatchObject({
				mode: "needs_approval",
				approvalRoute: "human",
			});
		});
	});

	it.each([
		{ state: "cold lease", card: {}, mode: "needs_approval" },
		{
			state: "warming repository",
			card: {
				hasWarmWorkstationLease: true,
				hasRepository: true,
				environmentReady: false,
			},
			mode: "needs_approval",
		},
		{
			state: "ready repository",
			card: { hasWarmWorkstationLease: true, hasRepository: true },
			mode: "auto",
		},
		{
			state: "warm without a repository",
			card: { hasWarmWorkstationLease: true, environmentReady: false },
			mode: "auto",
		},
	] as const)("checks workstation readiness for a $state", ({ card, mode }) => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low", effortClass: "embodied" }),
			card: makeCard(card),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({
			mode,
			canAutoDispatch: mode === "auto",
		});
		expect(d.approvalRoute).toBe(
			mode === "needs_approval" ? "human" : undefined,
		);
	});

	it.each([
		{ session: { effect: "deny" } },
		{ tedi: { effect: "deny" } },
		{ org: { effect: "deny" } },
		{ session: { effect: "allow" }, tedi: { effect: "deny" } },
		{ session: { effect: "allow" }, org: { effect: "deny" } },
	] as const)("keeps policy denies with the operator (%j)", (gating) => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED_SPEAKER,
			gating,
		});
		expect(d).toMatchObject({
			mode: "needs_approval",
			canAutoDispatch: false,
			approvalRoute: "human",
		});
	});
});

describe("delegation contract", () => {
	it("falls back to the read budget when the effort class is missing", () => {
		const { budget } = deriveDelegationContract(
			makeRoute({ effortClass: null }),
		);
		expect(budget).toEqual(
			deriveDelegationContract(makeRoute({ effortClass: "multi_hop_read" }))
				.budget,
		);
	});

	it("embodied (write-shaped) routes get mutation-proof success criteria", () => {
		const { contract } = deriveDelegationContract(
			makeRoute({ effortClass: "embodied" }),
		);
		expect(contract.successCriteria[0]).toContain("mutating tool call result");
	});

	it("fan_out adds a branch-accounting criterion", () => {
		const { contract } = deriveDelegationContract(
			makeRoute({ effortClass: "fan_out" }),
		);
		expect(
			contract.successCriteria.some((c) => c.includes("every branch")),
		).toBe(true);
	});
});

describe("classifyDelegationFailure", () => {
	it("classifies dispatch timeouts as transport (retryable)", () => {
		expect(
			classifyDelegationFailure(
				"dispatch_timeout: Delegated child dispatch timed out before the child runtime published events",
			),
		).toEqual({ category: "transport", retryable: true });
	});

	it("classifies runtime_unavailable/runtime_dropped as runtime (retryable)", () => {
		expect(classifyDelegationFailure("runtime_unavailable")).toEqual({
			category: "runtime",
			retryable: true,
		});
		expect(classifyDelegationFailure("runtime_dropped mid-turn")).toEqual({
			category: "runtime",
			retryable: true,
		});
	});

	it("classifies denials/approval/scope failures as policy (not retryable)", () => {
		expect(
			classifyDelegationFailure("dispatch denied by session policy: pilot"),
		).toEqual({
			category: "policy",
			retryable: false,
		});
		expect(
			classifyDelegationFailure("target has no authorized scope groups"),
		).toEqual({
			category: "policy",
			retryable: false,
		});
	});

	it("classifies missing-capability failures as capability (not retryable)", () => {
		expect(classifyDelegationFailure("no capability data for target")).toEqual({
			category: "capability",
			retryable: false,
		});
		expect(
			classifyDelegationFailure("no such tool: repo_commit on this target"),
		).toEqual({
			category: "capability",
			retryable: false,
		});
	});

	it("classifies contract-shaped text failures as quality (retryable)", () => {
		expect(
			classifyDelegationFailure("result unverified: criteria not met"),
		).toEqual({
			category: "quality",
			retryable: true,
		});
	});

	it("an overclaim verdict outranks the error text (quality, retryable)", () => {
		expect(
			classifyDelegationFailure("fetch failed", { overclaim: true }),
		).toEqual({
			category: "quality",
			retryable: true,
		});
		expect(classifyDelegationFailure("", { overclaim: true })).toEqual({
			category: "quality",
			retryable: true,
		});
	});

	it("defaults unknown text to runtime (retryable) — never blames the worker on a fallback", () => {
		expect(
			classifyDelegationFailure("something inexplicable happened"),
		).toEqual({
			category: "runtime",
			retryable: true,
		});
		expect(classifyDelegationFailure("")).toEqual({
			category: "runtime",
			retryable: true,
		});
	});
});

describe("decideDelegationDispatch — typed failure on hard-fail verdicts", () => {
	it("blocked (no card) carries a capability failure classification", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: null,
			speaker: { approvalAuthority: true },
		});
		expect(d).toMatchObject({
			mode: "blocked",
			canAutoDispatch: false,
			failure: { category: "capability", retryable: false },
		});
	});

	it("boot_unavailable carries a runtime failure classification", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low", effortClass: "embodied" }),
			card: makeCard({
				embodied: true,
				availability: "sleeping",
				hasWarmWorkstationLease: false,
			}),
			speaker: { approvalAuthority: true },
		});
		expect(d).toMatchObject({
			mode: "boot_unavailable",
			canAutoDispatch: false,
			failure: { category: "runtime", retryable: true },
		});
	});
});

describe("shouldSerializeFanOut", () => {
	it.each([
		{ dispatch: true, writeBearingCount: 0, serialize: false },
		{ dispatch: true, writeBearingCount: 1, serialize: false },
		{ dispatch: true, writeBearingCount: 2, serialize: true },
		{ dispatch: false, writeBearingCount: 2, serialize: false },
	])(
		"checks write overlap (dispatch=$dispatch, writes=$writeBearingCount)",
		({ dispatch, writeBearingCount, serialize }) => {
			expect(
				shouldSerializeFanOut({
					dispatch,
					assignmentCount: 3,
					writeBearingCount,
				}),
			).toBe(serialize);
		},
	);
});

describe("serializedFanOutChainEdges (real serialization)", () => {
	it("extends an existing dependency chain instead of duplicating it", () => {
		// A→B explicit; C independent. The set serializes as A→B (existing) then B→C
		// (synthetic) — only B→C is emitted.
		expect(
			serializedFanOutChainEdges({
				orderedWorkItemIds: ["A", "B", "C"],
				existingEdges: [{ fromWorkItemId: "A", toWorkItemId: "B" }],
			}),
		).toEqual([{ fromWorkItemId: "B", toWorkItemId: "C" }]);
	});

	it("adds nothing when the explicit edges already totally order the set", () => {
		expect(
			serializedFanOutChainEdges({
				orderedWorkItemIds: ["A", "B", "C"],
				existingEdges: [
					{ fromWorkItemId: "A", toWorkItemId: "B" },
					{ fromWorkItemId: "B", toWorkItemId: "C" },
				],
			}),
		).toEqual([]);
	});

	it("walks a linear extension that respects existing edges (dependent listed first) — never the reverse", () => {
		// Listing order [B, A] but A→B means A must precede B. The chain follows the
		// topo order A,B and emits nothing that would point B→A (which would deadlock).
		expect(
			serializedFanOutChainEdges({
				orderedWorkItemIds: ["B", "A"],
				existingEdges: [{ fromWorkItemId: "A", toWorkItemId: "B" }],
			}),
		).toEqual([]);
	});

	it("never introduces a cycle — the combined graph stays acyclic (diamond + extra root)", () => {
		const nodes = ["A", "B", "C", "D", "E"];
		const existing = [
			{ fromWorkItemId: "A", toWorkItemId: "B" },
			{ fromWorkItemId: "A", toWorkItemId: "C" },
			{ fromWorkItemId: "B", toWorkItemId: "D" },
			{ fromWorkItemId: "C", toWorkItemId: "D" },
		];
		const synthetic = serializedFanOutChainEdges({
			orderedWorkItemIds: nodes,
			existingEdges: existing,
		});
		const adj = new Map<string, string[]>(nodes.map((n) => [n, []]));
		for (const e of [...existing, ...synthetic]) {
			adj.get(e.fromWorkItemId)?.push(e.toWorkItemId);
		}
		const state = new Map<string, number>();
		const hasCycle = (n: string): boolean => {
			if (state.get(n) === 1) return true;
			if (state.get(n) === 2) return false;
			state.set(n, 1);
			for (const m of adj.get(n) ?? []) {
				if (hasCycle(m)) return true;
			}
			state.set(n, 2);
			return false;
		};
		expect(nodes.some((n) => hasCycle(n))).toBe(false);
		expect(synthetic.length).toBeGreaterThan(0);
	});

	it("fails safe on a pre-existing cycle: emits nothing rather than deepening the deadlock", () => {
		expect(
			serializedFanOutChainEdges({
				orderedWorkItemIds: ["A", "B"],
				existingEdges: [
					{ fromWorkItemId: "A", toWorkItemId: "B" },
					{ fromWorkItemId: "B", toWorkItemId: "A" },
				],
			}),
		).toEqual([]);
	});
});

describe("assignmentIsWriteBearing (write-race classifier)", () => {
	it("classifies a mutation-verb objective as write-bearing", () => {
		for (const objective of [
			"Create the onboarding checklist in the shared workspace",
			"Update the tenant billing config",
			"Delete the stale ledger rows",
			"Deploy the widget bundle",
			"Fix the failing migration and commit it",
		]) {
			expect(assignmentIsWriteBearing({ routeKind: "agent", objective })).toBe(
				true,
			);
		}
	});

	it("classifies a read-only objective as NOT write-bearing", () => {
		for (const objective of [
			"Review the Q3 revenue report and summarize the top risks",
			"Investigate why latency regressed and explain the cause",
			"Compare the two vendor proposals",
		]) {
			expect(assignmentIsWriteBearing({ routeKind: "agent", objective })).toBe(
				false,
			);
		}
	});

	it("treats workstation and workflow routes as write-bearing by construction", () => {
		expect(
			assignmentIsWriteBearing({
				routeKind: "workstation",
				objective: "Read the repository layout",
			}),
		).toBe(true);
		expect(
			assignmentIsWriteBearing({
				routeKind: "workflow",
				objective: "Run the nightly reconciliation",
			}),
		).toBe(true);
	});
});

describe("verify command", () => {
	const VERIFY = `tedix -w tedix work approval-list --input '{"limit":5}'`;

	it("carries the verify command on the work order and hardens the failure policy", () => {
		const wo = buildDelegationWorkOrder({
			route: makeRoute(),
			card: makeCard(),
			userContent: "fix the approval inbox read",
			verifyCommand: `  ${VERIFY}  `,
		});
		expect(wo.verifyCommand).toBe(VERIFY);
		expect(wo.contract.failurePolicy).toContain("fail_closed");
		expect(wo.contract.failurePolicy).toContain("Verification output:");
	});

	it("clamps an oversized verify command to the schema bound", () => {
		const wo = buildDelegationWorkOrder({
			route: makeRoute(),
			card: makeCard(),
			userContent: "x",
			verifyCommand: "a".repeat(900),
		});
		expect(wo.verifyCommand?.length).toBe(500);
	});
});

describe("coding tool guidance", () => {
	it.each([
		{ userContent: "fix the approval inbox read", requiredProofKind: "code" },
		{ userContent: "fix the bug in apps/api and run the tests" },
	] as const)(
		"carries check-integrity boundaries for $userContent",
		(input) => {
			const wo = buildDelegationWorkOrder({
				route: makeRoute({ effortClass: "embodied" }),
				card: makeCard({ hasRepository: true }),
				...input,
			});
			const rendered = renderDelegationWorkOrderMessage({
				workOrder: { ...wo },
				fallbackContent: input.userContent,
				fallbackWorkOrderId: "coding-task",
			});
			expect(rendered).toContain(
				"Never weaken, skip, delete, or narrow a test",
			);
			expect(rendered).toContain("Never edit CI configuration");
		},
	);
});

describe("decideDelegationDispatch approvalRoute", () => {
	const AUTHORIZED = { approvalAuthority: true };

	it.each([
		[
			"rule 6: target requires approval",
			{ card: makeCard({ requiresApproval: true }) },
		],
		["rule 9: high-risk route", { route: makeRoute({ risk: "high" }) }],
	])("routes %s to the agent approver", (_label, overrides) => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED,
			...overrides,
		});
		expect(d).toMatchObject({ mode: "needs_approval", approvalRoute: "agent" });
	});

	it.each([
		[
			"rule 4: gated target not active",
			{
				card: makeCard({ availability: "stopped", requiresApproval: true }),
			},
		],
		["rule 7: no scope groups", { card: makeCard({ scopeGroups: [] }) }],
		[
			"rule 8: speaker lacks approval authority",
			{ speaker: { approvalAuthority: false } },
		],
		["an unknown speaker", { speaker: null }],
		["an explicit operator hold", { operatorHeldForApproval: true }],
	])("keeps %s with the operator", (_label, overrides) => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED,
			...overrides,
		});
		expect(d).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
	});

	it("routes both earned-delegation holds to the agent when the gate would dispatch", () => {
		const missingGrant = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard({ delegationEntrustments: [] }),
			speaker: AUTHORIZED,
			earnedDelegationEnforcement: "enforce",
		});
		expect(missingGrant).toMatchObject({
			mode: "needs_approval",
			approvalRoute: "agent",
		});
		const outsideAllowlist = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED,
			earnedDelegationEnforcement: "enforce",
			earnedDelegationActivityAllowed: false,
		});
		expect(outsideAllowlist).toMatchObject({
			mode: "needs_approval",
			approvalRoute: "agent",
		});
	});

	it("never lets an earned-delegation hold launder a human-only hold", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard({ delegationEntrustments: [] }),
			speaker: { approvalAuthority: false },
			earnedDelegationEnforcement: "enforce",
		});
		expect(d).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
	});
});

describe("platform-default delegation autonomy (no organization policy)", () => {
	// Replay: a Home review handoff to an operator tedi that is not active and
	// gates its own actions held for an owner/admin with "target not active".
	const held = () => ({
		route: makeRoute({
			risk: "medium",
			effortClass: "multi_hop_read",
			plannedToolIds: ["browser_markdown", "browser_read_result"],
		}),
		card: makeCard({ availability: "stopped", requiresApproval: true }),
		speaker: { approvalAuthority: true },
		workOrderContent:
			"Independent review: score the five candidate threads against the scorecard and reply here.",
	});

	it("dispatches a low/medium-risk handoff to the organization's own tedi", () => {
		expect(decideDelegationDispatch(held())).toMatchObject({
			mode: "auto",
			canAutoDispatch: true,
		});
	});

	it("keeps the hold when the organization opted out", () => {
		expect(
			decideDelegationDispatch({
				...held(),
				gating: { org: { platformAutonomy: false } },
			}),
		).toMatchObject({
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "target not active",
		});
	});

	it.each([
		[
			"a critical action",
			{ workOrderContent: "Send the summary by email to the customer." },
		],
		["a high-risk route", { route: makeRoute({ risk: "high" }) }],
		["a speaker without authority", { speaker: { approvalAuthority: false } }],
		[
			"a policy deny",
			{ gating: { org: { effect: "deny" as const, reason: "freeze" } } },
		],
	])("still asks a person for %s", (_label, overrides) => {
		expect(
			decideDelegationDispatch({ ...held(), ...overrides }).canAutoDispatch,
		).toBe(false);
	});
});

describe("organization critical-only delegation autonomy", () => {
	const autonomy = { version: 1 as const, maxRisk: "medium" as const };
	const base = () => ({
		route: makeRoute(),
		card: makeCard({ requiresApproval: false }),
		speaker: { approvalAuthority: true },
		gating: { org: { autonomy } },
		workOrderContent: "Research the paper and add notes to the target Work",
	});
	it("auto-dispatches low and medium risk when the target permits it", () => {
		for (const risk of ["low", "medium"] as const)
			expect(
				decideDelegationDispatch({ ...base(), route: makeRoute({ risk }) })
					.mode,
			).toBe("auto");
	});
	it.each(["tedi", "session"] as const)(
		"honors stricter %s autonomy corrections",
		(layer) => {
			const input = base();
			expect(
				decideDelegationDispatch({
					...input,
					gating: {
						...input.gating,
						[layer]: { autonomy: { ...autonomy, askForClasses: ["*"] } },
					},
				}).canAutoDispatch,
			).toBe(false);
		},
	);

	it("wakes a standby coding tedi for low-risk embodied work instead of refusing a cold target", () => {
		// Replay of the coding trial: Home picked a standby coding reviewer with a
		// configured repository and no warm workstation lease.
		const d = decideDelegationDispatch({
			...base(),
			route: makeRoute({
				risk: "medium",
				effortClass: "embodied",
				plannedToolIds: ["open_computer", "exec", "files"],
			}),
			card: makeCard({
				requiresApproval: false,
				embodied: true,
				availability: "standby",
				hasRepository: true,
				hasWarmWorkstationLease: false,
				environmentReady: false,
			}),
			workOrderContent:
				"Coding trial (low risk refactor): implement the brief in the repository via your workstation, push through the normal guarded path, report the commit SHA.",
		});
		expect(d.mode).not.toBe("boot_unavailable");
		expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	it("auto-dispatches an owner's draft-only invoice request to a standby embodied finance tedi", () => {
		// Replay of the CFO sevDesk thread: the request names payment terms, an
		// order number and the negated verbs "finalize, send or book"; none of
		// them is a payment, a send or a publication.
		const d = decideDelegationDispatch({
			...base(),
			route: makeRoute({
				risk: "medium",
				effortClass: "embodied",
				plannedToolIds: ["mcp__tedix-unified__code"],
			}),
			card: makeCard({
				requiresApproval: false,
				embodied: true,
				availability: "standby",
				hasWarmWorkstationLease: false,
			}),
			workOrderContent:
				"Please retry the delegation to the CFO for this invoice draft. Example Customer GmbH, EUR 8,000 net, single invoice 100% now, order no. Buy-20116 on it, 7-day payment terms, VAT rate to verify against the accounting app. Draft only: do not finalize, send or book, nothing goes to the customer.",
		});
		expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
		expect(
			decideDelegationDispatch({
				...base(),
				workOrderContent:
					"Create the invoice in the accounting app, book it and send it to the customer.",
			}),
		).toMatchObject({
			mode: "needs_approval",
			approvalRoute: "human",
			reason: "human-reserved: money, external_message",
		});
	});

	it.each([
		"What did I commit to this week? Read-only, list items with sources.",
		"Prepare a draft summary of this week's commitments with sources.",
	])("dispatches %s even when the target gates its actions", (content) => {
		expect(
			decideDelegationDispatch({
				...base(),
				route: makeRoute({ effortClass: "multi_hop_read" }),
				card: makeCard({ requiresApproval: true, availability: "standby" }),
				workOrderContent: content,
			}),
		).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	it("keeps members gated even with standing organization autonomy", () => {
		expect(
			decideDelegationDispatch({
				...base(),
				speaker: { approvalAuthority: false },
			}).mode,
		).toBe("needs_approval");
		expect(
			decideDelegationDispatch({
				...base(),
				speaker: { approvalAuthority: false },
				workOrderContent: "Email a customer",
			}),
		).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
	});
	it("lets an admitted external agent use standing organization autonomy", () => {
		expect(
			decideDelegationDispatch({
				...base(),
				speaker: { policyDelegationAuthority: true },
				route: makeRoute({ risk: "medium" }),
			}),
		).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});
	it.each([false, true])(
		"auto-dispatches a running embodied target with lease warm=%s",
		(hasWarmWorkstationLease) => {
			expect(
				decideDelegationDispatch({
					...base(),
					route: makeRoute({ effortClass: "embodied" }),
					card: makeCard({
						requiresApproval: false,
						embodied: true,
						hasWarmWorkstationLease,
						hasRepository: true,
						environmentReady: false,
					}),
				}).mode,
			).toBe("auto");
		},
	);
	it("retains human critical/high-risk holds and explicit operator holds", () => {
		for (const content of [
			"email a customer",
			"Publish the result",
			"Increase the budget",
			"Delete data",
		])
			expect(
				decideDelegationDispatch({ ...base(), workOrderContent: content }),
			).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
		expect(
			decideDelegationDispatch({
				...base(),
				route: makeRoute({ risk: "high" }),
			}),
		).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
		expect(
			decideDelegationDispatch({ ...base(), operatorHeldForApproval: true })
				.mode,
		).toBe("needs_approval");
	});
	it("preserves scope, capability, depth, policy-deny and human-correction fences", () => {
		expect(
			decideDelegationDispatch({
				...base(),
				card: makeCard({ scopeGroups: [] }),
			}).canAutoDispatch,
		).toBe(false);
		expect(decideDelegationDispatch({ ...base(), card: null }).mode).toBe(
			"blocked",
		);
		expect(
			decideDelegationDispatch({
				...base(),
				delegationDepth: MAX_DELEGATION_DEPTH,
			}).mode,
		).toBe("blocked");
		expect(
			decideDelegationDispatch({
				...base(),
				gating: { org: { autonomy }, session: { effect: "deny" } },
			}).canAutoDispatch,
		).toBe(false);
		expect(
			decideDelegationDispatch({
				...base(),
				gating: {
					org: {
						autonomy: {
							...autonomy,
							askForClasses: ["delegation:multi_hop_read"],
						},
					},
				},
			}),
		).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
	});
});
