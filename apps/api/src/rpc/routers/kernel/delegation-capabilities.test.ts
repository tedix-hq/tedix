import { describe, expect, it, vi } from "vite-plus/test";
import {
	buildAutoDelegationDispatcher,
	type ChildEnqueue,
} from "./auto-dispatch";
import { decideDelegationDispatch } from "./delegation-dispatch";
import { renderDelegationWorkOrderMessage } from "./delegation-request";
import { buildDelegationWorkOrder } from "./delegation-work-order";
import type { KernelRouteDecision } from "./route-schema";
import type { TediCapabilityCard } from "./tedi-capabilities";

const route: KernelRouteDecision = {
	routeKind: "delegate_tedi",
	answer: null,
	rationale: "Read the requested source",
	risk: "low",
	confidence: 1,
	effortClass: "single_read",
	targetTediId: "acme-reader",
	targetTediLabel: "Reader",
	targetActivityId: null,
	plannedToolIds: [],
	toolIntent: null,
	workflowHint: null,
	clarifyingQuestion: null,
	evidenceExpectation: "Cited result",
};

const readerCard: TediCapabilityCard = {
	tediId: "acme-reader",
	slug: "reader",
	name: "Reader",
	apps: [],
	scopeGroups: ["mcp:work"],
	skills: [],
	runtimeKind: "isolate",
	embodied: false,
	availability: "running",
	hasWarmWorkstationLease: false,
	hasRepository: false,
	depsReady: false,
	environmentReady: false,
	requiresApproval: false,
	delegationEntrustments: [],
	dispatchPolicy: null,
	mcpCapabilityProfile: null,
};

const recordId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";

function order(
	userContent: string,
	overrides: Partial<Parameters<typeof buildDelegationWorkOrder>[0]> = {},
) {
	return buildDelegationWorkOrder({
		userContent,
		card: readerCard,
		route,
		...overrides,
	});
}

describe("Work permissions", () => {
	it.each([
		[
			"read-only language",
			"Read-only: do not add a comment or mark items completed.",
		],
		[
			"pasted commit subjects",
			"Commits on main:\n1a2b3c4 fix(db): batch Work completion with its closing comment",
		],
	])("keeps Work reconciliation read-only with %s", (_label, context) => {
		const result = order(
			`Reconcile accepted Work items in project ${recordId}. Save the table as a document in the internal project.\n${context}`,
		);
		expect(result.capabilityPlan?.allowedToolIds).toEqual(
			expect.arrayContaining([
				"work.get_work_items_by_id",
				"work.list_work_item_events",
				"os.create_os_output",
			]),
		);
		expect(result.capabilityPlan?.allowedToolIds).not.toContain(
			"work.add_work_item_comment",
		);
		expect(result.capabilityPlan?.allowedToolIds).not.toContain(
			"work.complete_work_item",
		);
	});

	it("grants an omitted Work comment tool without granting completion", () => {
		const { capabilityPlan } = order(
			"Read Work history and add a closing comment",
		);
		expect(capabilityPlan?.allowedToolIds).toEqual(
			expect.arrayContaining([
				"work.list_work_item_attempts",
				"work.add_work_item_comment",
			]),
		);
		expect(capabilityPlan?.allowedToolIds).not.toContain(
			"work.complete_work_item",
		);
	});

	it("limits project closeout to the scoped tool after Git verification", () => {
		const result = order(
			`Work backlog hygiene for project ${recordId}: verify SHAs on origin/main. Mark each completed with a closing comment.`,
		);
		expect(result.executionRequirement.surface).toBe("workstation");
		expect(result.capabilityPlan?.allowedToolIds).toContain(
			"close_completed_work_item",
		);
		expect(result.capabilityPlan?.allowedToolIds).not.toContain(
			"work.add_work_item_comment",
		);
		expect(result.capabilityPlan?.allowedToolIds).not.toContain(
			"work.complete_work_item",
		);
	});

	it("can publish a feed post from Work history without closing Work", () => {
		const { capabilityPlan } = order(
			"Write the Today/Feed post from Work settled since yesterday; publish it.",
		);
		expect(capabilityPlan?.allowedToolIds).toEqual(
			expect.arrayContaining([
				"work.list_attempt_projection",
				"os.revise_os_output",
			]),
		);
		expect(capabilityPlan?.allowedToolIds).not.toContain(
			"work.complete_work_item",
		);
	});

	it.each([
		["Read the Today/Feed post", "os.get_os_output"],
		[
			"Research the repo and save a 1-page Output in this project.",
			"os.create_os_output",
		],
	])("does not grant Output revision for %s", (content, allowedTool) => {
		const { capabilityPlan } = order(content);
		expect(capabilityPlan?.allowedToolIds).toContain(allowedTool);
		expect(capabilityPlan?.allowedToolIds).not.toContain("os.revise_os_output");
	});

	it("leaves admission and settlement with Home when coding has linked Work", () => {
		const result = order(
			"Refactor the repository. Admission: create (or reuse the named existing) Work item, accept/start it; settle with full SHAs.",
		);
		expect(result.capabilityPlan?.allowedToolIds).toContain(
			"work.list_work_items",
		);
		for (const tool of [
			"work.start_work_attempt",
			"work.settle_work_attempt",
			"work.complete_work_item",
		]) {
			expect(result.capabilityPlan?.allowedToolIds).not.toContain(tool);
		}
		expect(
			renderDelegationWorkOrderMessage({
				workOrder: { ...result, workItemId: "linked-work" },
				fallbackContent: "",
				fallbackWorkOrderId: "order",
			}),
		).toContain("Home and the native runtime manage admission");
	});

	it("does not grant a Work comment tool for source-code comments", () => {
		const { capabilityPlan } = order(
			"Refactor the repository for the Work item. Leave the header comment intact; keep index.ts untouched except a comment path fix.",
		);
		expect(capabilityPlan?.allowedToolIds).toContain("work.list_work_items");
		expect(capabilityPlan?.allowedToolIds).not.toContain(
			"work.add_work_item_comment",
		);
	});

	it("binds steward closeout to the supplied records and native tools", () => {
		const targets = [
			{
				id: recordId,
				expectedWorkItemVersion: 2,
				repositoryTargetId: "configured-os",
			},
		];
		const { capabilityPlan } = order(
			"Review and close exactly the supplied Work records",
			{
				stewardCloseoutTargets: targets,
			},
		);
		expect(capabilityPlan).toMatchObject({
			stewardCloseoutTargets: targets,
			allowedToolIds: ["read_steward_work", "complete_steward_work"],
		});
	});
});

describe("exact tool mappings", () => {
	it("falls back for an unmapped Work comment even when a page reader is available", () => {
		const content =
			"Work abcdef01\nRead documentation at https://example.com\nPost a comment.";
		const result = order(content, { card: null });
		expect(result.capabilityPlanDecision).toMatchObject({
			capabilityPlan: null,
			reason: expect.stringContaining("work.comment"),
		});
		const mapped = order(content, {
			card: null,
			route: { ...route, plannedToolIds: ["work.add_work_item_comment"] },
		});
		expect(mapped.capabilityPlan?.allowedToolIds).toContain(
			"work.add_work_item_comment",
		);
	});

	it("passes the mapping failure to the supervised child without an exact plan", async () => {
		const content = "Draft an email reply";
		const workOrder = order(content);
		expect(
			decideDelegationDispatch({
				route,
				card: readerCard,
				speaker: { approvalAuthority: true },
				capabilityPlan: workOrder.capabilityPlan,
			}).mode,
		).toBe("auto");
		const enqueueChild = vi.fn<ChildEnqueue>(async () => ({
			status: "queued",
			runId: "child-run",
		}));
		await buildAutoDelegationDispatcher({
			predictChildRunId: () => "child-run",
			enqueueChild,
		})({
			homeRunId: "home-run",
			homeConversationId: "conversation",
			userMessageId: "message",
			content,
			delegatedTediId: readerCard.tediId,
			organizationId: "example-org",
			workOrder,
		});
		const queuedOrder =
			enqueueChild.mock.calls[0]?.[0].metadata.delegationWorkOrder;
		expect(queuedOrder).toMatchObject({
			capabilityPlanDecision: {
				capabilityPlan: null,
				reason: expect.stringContaining("email.draft"),
			},
		});
		expect(queuedOrder).not.toHaveProperty("capabilityPlan");
	});

	it("allows drafting without inheriting the planner's send tool", () => {
		const { capabilityPlan } = order("Draft an email reply", {
			route: {
				...route,
				plannedToolIds: ["acme_mail.create_draft", "acme_mail.send_email"],
			},
		});
		expect(capabilityPlan?.allowedToolIds).toEqual(["acme_mail.create_draft"]);
	});

	it.each(["sevdesk-tedix", "mcp__tedix-unified__code", "sevdesk"])(
		"leaves the app grant %s under the executor ceiling",
		(grant) => {
			const result = order(
				"Draft a customer invoice in the accounting app. Do not send.",
				{
					card: { ...readerCard, apps: ["sevdesk"] },
					route: { ...route, plannedToolIds: [grant] },
				},
			);
			expect(result.capabilityPlan).toBeUndefined();
		},
	);

	it.each([
		`output ${recordId}`,
		`https://example.com/outputs/${recordId}`,
		`https://example.com/workspace/${workspaceId}?workpiece=output%3A${recordId}&pane=workpiece`,
	])("limits readback to the requested Output: %s", (reference) => {
		const { capabilityPlan } = order(`Read ${reference}`, {
			route: {
				...route,
				plannedToolIds: [
					"read_operator_records",
					"acme_os.get_os_output",
					"acme_os.update_os_output",
				],
			},
		});
		expect(capabilityPlan).toMatchObject({
			outputIds: [recordId],
			allowedToolIds: ["acme_os.get_os_output"],
		});
	});

	it("does not grant Output readback without an Output reference", () => {
		const result = order("Read that output", {
			route: { ...route, plannedToolIds: ["acme_os.get_os_output"] },
		});
		expect(result.capabilityPlanDecision).toMatchObject({
			capabilityPlan: null,
			reason: expect.stringContaining("output.reference"),
		});
	});
});

describe("execution surface", () => {
	it("keeps a linked document native despite an embodied plan and CLI checkout metadata", () => {
		const url = "https://example.com/deploy/docs";
		const content = `TLDR ${url}\n\nLocal terminal context:\n- cwd: /workspace/acme\n- origin: https://code.example/acme/repo.git`;
		const result = order(content, {
			route: {
				...route,
				effortClass: "embodied",
				plannedToolIds: ["browser_markdown", "browser_read_result"],
			},
		});
		expect(result.executionRequirement.surface).toBe("native");
		expect(result.capabilityPlan).toMatchObject({
			urls: [url],
			allowedToolIds: ["browser_markdown", "browser_read_result"],
		});
	});

	it("uses a workstation for a Git push even when appended metadata says no workstation", () => {
		const result = order(
			"Fix the repository and git push the change\n\nLocal terminal context:\n- cwd: /workspace/no workstation",
		);
		expect(result.executionRequirement.surface).toBe("workstation");
		expect(result.capabilityPlan?.allowedToolIds).toContain("open_computer");
		expect(result.capabilityPlan?.allowedToolIds).not.toContain(
			"tedix_mcp_code",
		);
	});

	it("keeps supplied-findings consultation off the checkout", () => {
		const result = order(
			"No repo research is required. Consult the CTO about supported skill ownership routes using only these supplied findings. The repository contract says ownership is attach-only.",
			{ card: { ...readerCard, hasRepository: true } },
		);
		expect(result.executionRequirement.requiredCapabilities).not.toContain(
			"repository_read",
		);
		expect(result.capabilityPlan?.allowedToolIds ?? []).not.toContain(
			"repo_load",
		);
	});

	it("still requires a checkout when earlier repository research has not been done", () => {
		const result = order(
			"No repository research has been done yet. Inspect the repository implementation of skill ownership.",
		);
		expect(result.capabilityPlan?.requiredCapabilities).toContain(
			"repository.read",
		);
	});

	it("keeps a gadget runtime edit in the repo despite a no-research instruction", () => {
		const result = order(
			"No repository research is needed. Fix the gadget runtime loader in the repository.",
		);
		expect(result.capabilityPlan?.requiredCapabilities).toContain(
			"repository.edit",
		);
		expect(result.capabilityPlan?.allowedToolIds).toContain("open_computer");
		expect(result.capabilityPlan?.allowedToolIds).not.toContain("clone_repo");
	});

	it("uses the open workspace app and drafts an edit even on an approval-required tedi", () => {
		const gadgetId = "b7fa45bd-5bdc-4987-95c3-ee6afbe3129a";
		const result = order(
			`Workspace file: Screenshot.png (https://acme.os.tedix.dev/outputs/${recordId})\n\nFix the loading UI for the workspace app.`,
			{
				card: { ...readerCard, requiresApproval: true },
				route: {
					...route,
					effortClass: "embodied",
					plannedToolIds: ["open_computer", "exec"],
				},
				workspace: {
					id: workspaceId,
					name: "Example",
					workpiece: { kind: "gadget", id: gadgetId, name: "Research" },
				},
			},
		);
		expect(result.executionRequirement.surface).toBe("native");
		expect(result.capabilityPlan).toBeUndefined();
		const guidance = result.toolGuidance.join("\n");
		expect(guidance).toContain(
			`get_os_gadget_code({ workspaceId: "${workspaceId}", gadgetId: "${gadgetId}" })`,
		);
		expect(guidance).toContain("files: { [path]: text }");
		expect(guidance).toContain("propose_os_app_edit without asking first");
		expect(guidance).not.toContain("browser_markdown");
		expect(result.boundaries.join("\n")).toContain(
			"An app draft is not a write: open it without asking.",
		);
	});

	it("finds the app in the given workspace when no app is open", () => {
		const result = order("Fix the loading UI for the workspace app", {
			workspace: { id: workspaceId, name: "Example" },
		});
		const guidance = result.toolGuidance.join("\n");
		expect(guidance).toContain(
			`list_os_gadgets({ workspaceId: "${workspaceId}" })`,
		);
		expect(guidance).toContain("{ items: [{ id, name }] }");
	});
});

describe("web search delegation", () => {
	it.each([
		"Search the web for widget pricing",
		"What is the latest version of Widget?",
		"Look this up: widget pricing",
	])(
		"infers search and source readback when the planner omitted tools: %s",
		(content) => {
			const { capabilityPlan } = order(content, {
				card: { ...readerCard, webSearch: true },
			});
			expect(capabilityPlan?.allowedToolIds).toEqual([
				"web_search",
				"browser_markdown",
				"browser_read_result",
			]);
		},
	);

	it("falls back when an explicit web lookup cannot use native search", () => {
		const result = order(
			"Read https://example.com/widgets and search the web for widget pricing.",
		);
		expect(result.capabilityPlanDecision).toMatchObject({
			capabilityPlan: null,
			reason: expect.stringContaining("web.search"),
		});
	});

	it.each([true, false])(
		"honors the tedi's native search capability (%s) for a planned search",
		(webSearch) => {
			const { capabilityPlan } = order(
				"What changed in public widget pricing?",
				{
					card: { ...readerCard, webSearch },
					route: { ...route, plannedToolIds: ["web_search"] },
				},
			);
			expect(capabilityPlan?.allowedToolIds).toEqual(
				webSearch
					? ["web_search", "browser_markdown", "browser_read_result"]
					: [],
			);
		},
	);
});
