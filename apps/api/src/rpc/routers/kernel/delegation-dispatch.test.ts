import { describe, expect, it } from "vite-plus/test";
import {
	assignmentIsWriteBearing,
	serializedFanOutChainEdges,
	shouldSerializeFanOut,
} from "./delegation-fan-out";
import type { ExecutionRequirement } from "@tedix/api-contract/schemas/execution-requirement";
import { deriveDelegationContract } from "./delegation-contract";
import { renderDelegationWorkOrderMessage } from "./delegation-request";
import { buildDelegationWorkOrder } from "./delegation-work-order";
import {
	decideDelegationDispatch,
	MAX_DELEGATION_DEPTH,
} from "./delegation-dispatch";
import { renderDelegationResponse } from "./route-response";
import { classifyDelegationFailure } from "./delegation-failure";
import { deriveExecutionRequirement } from "./delegation-execution-requirement";
import { hasMatchingDelegationEntrustment } from "./delegation-authority-envelope";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

describe("task-scoped earned delegation", () => {
	it("binds invoice reads to the exact grant so the child cannot inherit broader access", () => {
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

	it("prevents a missing grant from blocking dispatch or going unrecorded in shadow mode", () => {
		const decision = decideDelegationDispatch({
			route: makeRoute(),
			card: makeCard({ delegationEntrustments: [] }),
			speaker: { approvalAuthority: true },
			earnedDelegationEnforcement: "shadow",
		});
		expect(decision.mode).toBe("auto");
		expect(decision.earnedDelegationShadow).toBe(true);
	});
	it("withholds URL-reading authority when the grant is expired or omits a required tool", () => {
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

it("refuses publication to the Tedix repository before any approval or dispatch", () => {
	const route = makeRoute({ risk: "high", effortClass: "embodied" });
	const card = makeCard({
		hasRepository: true,
		repositoryUrl: "https://github.com/tedix-hq/tedix.git",
	});
	const decide = (
		workOrderContent: string,
		target = card,
		executionRequirement?: ExecutionRequirement,
	) =>
		decideDelegationDispatch({
			route,
			card: target,
			workOrderContent,
			executionRequirement,
			speaker: { approvalAuthority: true },
			operatorHeldForApproval: true,
		});
	const content = "Fix the bug, run the focused tests, then push to main.";
	const workOrder = buildDelegationWorkOrder({
		route,
		card,
		userContent: content,
	});
	const decision = decide(content, card, workOrder.executionRequirement);
	expect(decision).toMatchObject({
		mode: "blocked",
		canAutoDispatch: false,
		reason: expect.stringMatching(/verified runner.*work handoff/),
		failure: { category: "capability", retryable: false },
	});
	expect(
		renderDelegationResponse(route, {
			workOrder,
			decision,
		}),
	).toContain("work handoff");
	expect(
		decide("Complete the accepted Work.", card, workOrder.executionRequirement),
	).toMatchObject({
		mode: "blocked",
		reason: expect.stringContaining("work handoff"),
	});
	const plannedOrder = buildDelegationWorkOrder({
		route: { ...route, repositoryPublication: "git_push" },
		card,
		userContent: "Make the revised implementation available to everyone.",
	});
	expect(plannedOrder.executionRequirement.requiredCapabilities).toContain(
		"git_push",
	);
	expect(
		decide(plannedOrder.sourceContent, card, plannedOrder.executionRequirement),
	).toMatchObject({
		mode: "blocked",
		reason: expect.stringContaining("work handoff"),
	});
	for (const request of [
		"Push these changes to main.",
		"Push a fix to main.",
		"Fix the typo and ship it to main.",
		"Fix the typo and commit it to main.",
		"Fix the bug and get it onto main.",
		"Fix it, commit, push.",
		"Fix the bug. Push when tests pass.",
		"Fix the bug, test it, push.",
		"Behebe den Fehler und pushe auf main.",
		"Push the fix.",
		"Then push the fix.",
		"Now push it to main.",
		"Update the README and push.",
		"Make the change on main and push",
		"Change the label and push the change",
		"Add a test, then push it.",
		"Fix the bug and push upstream.",
		"Fix the bug and make sure to push it to main.",
		"Land it.",
		"Publish the fix.",
		"Merge this.",
		"Fix the bug and push the fix to GitHub.",
		"Fix the bug and push it to the main branch.",
		"Fix the bug and push it up.",
		"Fix the bug and push directly to main.",
		"Fix the bug and finally push it.",
		"Fix the bug and push all the changes.",
		"Please push the fix for the login bug.",
		"Push the changes to GitHub.",
		"Rename the function and land it.",
		"Remove the flag and merge it.",
		"Rename the function and land it without delay.",
		"Please upload the patch to staging, then push the commit for the reports page to our mirror.",
		"Publish the branch with the migration to the release/next branch.",
	]) {
		expect(decide(request), request).toMatchObject({
			mode: "blocked",
			reason: expect.stringContaining("work handoff"),
		});
	}
	for (const request of [
		"Change no files. In two sentences, explain what git push does.",
		"Send a push to my phone when the tests finish.",
		"Write the release note and publish it.",
		"Summarise the two reports and merge the changes into one document.",
		"Why can't you push to main from your computer?",
		"Add a push to talk button.",
		"Commit locally; the Mac runner will push to main.",
		"Draft the changelog and land this in the Notion page.",
		"Get the logs on main. Change no files, run no tool, reply OK only.",
		"Fix the bug, but do not git push.",
		"Fix the bug, but don't commit or push to main.",
		"Explain how to commit and push to main.",
		"Run git push --dry-run.",
		"Merge the fix into the local branch.",
		"Write the release notes. Publish them on the website.",
		"Push to talk.",
	]) {
		expect(decide(request), request).toMatchObject({ mode: "needs_approval" });
	}
	expect(
		decide("Fix it and run bun run push", {
			...card,
			repositoryUrl: "https://github.com/example/project.git",
		}).mode,
	).not.toBe("blocked");
});

describe("buildDelegationWorkOrder", () => {
	it("prevents a request for the person’s Mac from running on a cloud computer", () => {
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

	it("prevents full shell validation from dispatching without an execution surface", () => {
		const requirement = deriveExecutionRequirement(
			"Install dependencies and run the full test suite in the shell",
			makeRoute({ effortClass: "multi_hop_read" }),
		);
		expect(requirement).toMatchObject({
			surface: "workstation",
			requiredCapabilities: ["dependency_install", "tests", "process"],
		});
	});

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

	it("blocks dispatch when full tests would violate the native-only instruction", () => {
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

	it.each([
		{ maxToolCalls: 2, maxTokens: 800, maxUsd: 1 },
		{ deadlineMs: 60_000 },
	])(
		"prevents caller budget caps from being overwritten or omitted caps from going unset (%j)",
		(budget) => {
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
		},
	);
});

describe("outputSchema task mode (opt-in Tedix result-contract pattern)", () => {
	const schema = {
		type: "object",
		required: ["status"],
		properties: { status: { type: "string", enum: ["ok", "partial"] } },
	};

	it("prevents the child from losing the requested structured output contract", () => {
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
	] as const)(
		"prevents missing or spurious repository validation instructions for $userContent (required=$projectValidation)",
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
	});

	it("prevents the depth limit from rejecting the last permitted hop", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED_SPEAKER,
			delegationDepth: MAX_DELEGATION_DEPTH - 1,
		});
		expect(d).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});

	// Its Work is rated high at acceptance. An owner approves by asking; an
	// agent on standing policy cannot, and dispatching would fail admission.
	it("prevents a medium-risk route from bypassing the high-risk Work admission hold", () => {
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
		"prevents a billing read from being held or a billing write from bypassing approval: %s",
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

	it("prevents rejecting a standby workstation target that can wake after human approval", () => {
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

	it("prevents a human approval request for a target that cannot run the workstation task", () => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low", effortClass: "embodied" }),
			card: makeCard({ runtimeKind: "agent", embodied: false }),
			speaker: AUTHORIZED_SPEAKER,
		});
		expect(d).toMatchObject({ mode: "blocked", canAutoDispatch: false });
		expect(d.approvalRoute).toBeUndefined();
	});

	describe('session allow ("Always allow this session")', () => {
		const session = { effect: "allow" as const, reason: "operator allowed" };

		it("prevents repeated approval prompts after a valid session allow", () => {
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
		])(
			"prevents session allow from bypassing the human hold for %s",
			(_label, overrides) => {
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
			},
		);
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
	] as const)(
		"prevents early dispatch or an unnecessary hold for $state (expected $mode)",
		({ card, mode }) => {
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
		},
	);

	it.each([
		{ session: { effect: "deny" } },
		{ session: { effect: "allow" }, tedi: { effect: "deny" } },
		{ session: { effect: "allow" }, org: { effect: "deny" } },
	] as const)(
		"prevents policy denials from dispatching without human approval (%j)",
		(gating) => {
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
		},
	);
});

describe("delegation contract", () => {
	it("prevents a write task from accepting success without mutation evidence", () => {
		const { contract } = deriveDelegationContract(
			makeRoute({ effortClass: "embodied" }),
		);
		expect(contract.successCriteria[0]).toContain("mutating tool call result");
	});
});

describe("classifyDelegationFailure", () => {
	it.each([
		[
			"dispatch_timeout: Delegated child dispatch timed out before the child runtime published events",
			undefined,
			{ category: "transport", retryable: true },
		],
		[
			"dispatch denied by session policy: pilot",
			undefined,
			{ category: "policy", retryable: false },
		],
		[
			"target has no authorized scope groups",
			undefined,
			{ category: "policy", retryable: false },
		],
		[
			"no such tool: repo_commit on this target",
			undefined,
			{ category: "capability", retryable: false },
		],
		[
			"result unverified: criteria not met",
			undefined,
			{ category: "quality", retryable: true },
		],
		[
			"fetch failed",
			{ overclaim: true },
			{ category: "quality", retryable: true },
		],
		[
			"something inexplicable happened",
			undefined,
			{ category: "runtime", retryable: true },
		],
	])("classifies %s", (message, options, expected) => {
		expect(classifyDelegationFailure(message, options)).toEqual(expected);
	});
});

describe("decideDelegationDispatch — typed failure on hard-fail verdicts", () => {
	it("keeps an unavailable workstation eligible for runtime recovery", () => {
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
		{ dispatch: true, writeBearingCount: 1, serialize: false },
		{ dispatch: true, writeBearingCount: 2, serialize: true },
		{ dispatch: false, writeBearingCount: 2, serialize: false },
	])(
		"prevents write races or needless serialization (dispatch=$dispatch, writes=$writeBearingCount)",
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
	it.each([
		{ members: ["A", "A", "B"], expected: [] },
		{
			members: ["B", "A", "A", "C"],
			expected: [{ fromWorkItemId: "B", toWorkItemId: "C" }],
		},
	])(
		"serializes duplicate members only once ($members)",
		({ members, expected }) => {
			expect(
				serializedFanOutChainEdges({
					orderedWorkItemIds: members,
					existingEdges: [{ fromWorkItemId: "A", toWorkItemId: "B" }],
				}),
			).toEqual(expected);
		},
	);

	it("prevents deadlock when a dependent is listed before its blocker", () => {
		expect(
			serializedFanOutChainEdges({
				orderedWorkItemIds: ["B", "A", "C"],
				existingEdges: [{ fromWorkItemId: "A", toWorkItemId: "B" }],
			}),
		).toEqual([{ fromWorkItemId: "B", toWorkItemId: "C" }]);
	});

	it("prevents new dependency cycles when serializing a diamond and an independent branch", () => {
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

	it("prevents adding blockers to a plan that is already deadlocked", () => {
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
	it("prevents an agent branch that deletes data from escaping write serialization", () => {
		expect(
			assignmentIsWriteBearing({
				routeKind: "agent",
				objective: "Delete the stale ledger rows",
			}),
		).toBe(true);
	});

	it("prevents a read-only investigation from triggering write serialization", () => {
		expect(
			assignmentIsWriteBearing({
				routeKind: "agent",
				objective: "Investigate why latency regressed and explain the cause",
			}),
		).toBe(false);
	});

	it("prevents workstation and workflow writes from racing when their objective lacks a mutation verb", () => {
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

	it("prevents a child from losing the supplied command or reporting unverified success", () => {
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
});

describe("coding tool guidance", () => {
	it.each([
		{ userContent: "fix the approval inbox read", requiredProofKind: "code" },
		{ userContent: "fix the bug in apps/api and run the tests" },
	] as const)(
		"prevents a coding delegation from dropping instructions to preserve checks for $userContent",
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
			"a target requiring approval",
			{ card: makeCard({ requiresApproval: true }) },
		],
		["a high-risk route", { route: makeRoute({ risk: "high" }) }],
	])("prevents bypassing the agent approver for %s", (_label, overrides) => {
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
			"an inactive gated target",
			{
				card: makeCard({ availability: "stopped", requiresApproval: true }),
			},
		],
		["a target with no scope groups", { card: makeCard({ scopeGroups: [] }) }],
		[
			"a speaker without approval authority",
			{ speaker: { approvalAuthority: false } },
		],
		["an unknown speaker", { speaker: null }],
		["an explicit operator hold", { operatorHeldForApproval: true }],
	])("prevents bypassing human approval for %s", (_label, overrides) => {
		const d = decideDelegationDispatch({
			route: makeRoute({ risk: "low" }),
			card: makeCard(),
			speaker: AUTHORIZED,
			...overrides,
		});
		expect(d).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
	});

	it("prevents dispatch without a matching, allowed earned grant", () => {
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

	it("prevents agent approval from overriding a human-only hold when the earned grant is missing", () => {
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

	it("prevents default autonomy from stalling an authorized review handoff", () => {
		expect(decideDelegationDispatch(held())).toMatchObject({
			mode: "auto",
			canAutoDispatch: true,
		});
	});

	it("prevents default autonomy from bypassing the organization’s opt-out", () => {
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
	])(
		"prevents default autonomy from overriding the dispatch hold for %s",
		(_label, overrides) => {
			expect(
				decideDelegationDispatch({ ...held(), ...overrides }).canAutoDispatch,
			).toBe(false);
		},
	);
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
	it.each(["tedi", "session"] as const)(
		"prevents organization autonomy from ignoring a stricter %s correction",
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

	it("prevents a draft-only invoice from being held or a real invoice send from bypassing approval", () => {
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

	it("prevents rejecting an admitted external agent acting within standing autonomy", () => {
		expect(
			decideDelegationDispatch({
				...base(),
				speaker: { policyDelegationAuthority: true },
				route: makeRoute({ risk: "medium" }),
			}),
		).toMatchObject({ mode: "auto", canAutoDispatch: true });
	});
	it("prevents standing autonomy from bypassing human holds on critical, high-risk, or explicitly held work", () => {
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
			decideDelegationDispatch({ ...base(), operatorHeldForApproval: true }),
		).toMatchObject({ mode: "needs_approval", approvalRoute: "human" });
	});
	it("prevents standing autonomy from bypassing scope, capability, depth, and policy restrictions", () => {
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
