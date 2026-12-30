import type { Rule } from "@tedix/api-contract/schemas/rules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { memorySearchSchema } from "@/lib/memory-browser";
import { MemoryBrowser } from "./memory-browser";
import { decisionRow } from "./memory-browser-rows";
import { MemoryRuleActions } from "./memory-rule-editor";

const { getRule, listRules, listLessons, listMembers } = vi.hoisted(() => ({
	getRule: vi.fn(),
	listRules: vi.fn(),
	listLessons: vi.fn(),
	listMembers: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		rules: {
			get: getRule,
			list: listRules,
			create: vi.fn(),
			update: vi.fn(),
			retire: vi.fn(),
			restore: vi.fn(),
			approve: vi.fn(),
		},
		agentTurnTriage: { listLessons },
		members: { listMembers },
		memoryGraph: {
			browse: vi.fn(),
			listDomains: vi.fn(),
			optimize: { backlog: vi.fn() },
		},
		knowledge: { list: vi.fn() },
		rationaleRecords: { list: vi.fn(), getById: vi.fn() },
	},
}));
vi.mock("@/lib/use-os-preferences", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/use-os-preferences")>()),
	useOsOperationalContext: () => ({ data: { organization: { id: "org-1" } } }),
}));
vi.mock("./lesson-effectiveness", () => ({ LessonEffectiveness: () => null }));
vi.mock("./memory-causal-chain", () => ({ MemoryCausalChain: () => null }));
vi.mock("./memory-similar-decisions", () => ({
	MemorySimilarDecisions: () => null,
}));

it("keeps decision evidence JSON closed and hides raw run ids", () => {
	const row = decisionRow({
		id: "d1",
		tediId: "t1",
		orgId: "org-1",
		category: "release",
		action: "Ship it",
		rationale: "Because",
		outcome: null,
		outcomeStatus: "pending",
		confidence: 0.9,
		evidence: { marker: "evidence-json" },
		approvalRequestId: null,
		objectiveId: null,
		workItemId: null,
		toolCallRefs: null,
		runId: "kernel-run-123",
		proofRef: null,
		createdAt: "2026-01-01T00:00:00Z",
		completedAt: null,
	});
	const html = renderToStaticMarkup(<>{row.details}</>);
	expect(html).toContain("Because");
	expect(html).not.toContain("evidence-json");
	expect(html).not.toContain("kernel-run-123");
});

it("shows a waiting rule's unnamed author by email, even if the evidence lookup fails", async () => {
	const rule = {
		id: "rule-1",
		text: "Keep decision records",
		state: "pending",
		origin: "written",
		scope: "organization",
		authorUserId: "member-sub",
		revision: 1,
		createdAt: "2026-01-01T00:00:00Z",
	};
	listRules.mockResolvedValue({
		rules: [
			{
				...rule,
				id: "another-rule",
				state: "active",
				text: "Save receipts",
				proposal: { text: "Save all receipts" },
			},
		],
		nextOffset: 100,
	});
	getRule.mockResolvedValue(rule);
	listMembers.mockResolvedValue({
		data: [
			{
				userId: "member",
				descopeUserId: "member-sub",
				name: null,
				email: "member@example.test",
			},
		],
		pagination: { hasMore: false },
	});
	listLessons
		.mockRejectedValueOnce(new Error("Evidence lookup failed"))
		.mockResolvedValueOnce({
			lessons: [{ id: rule.id, text: rule.text, learnedFrom: null }],
		});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MemoryBrowser
						search={memorySearchSchema.parse({ tab: "rules", detail: rule.id })}
						onSearch={() => {}}
					/>
				</QueryClientProvider>,
			);
		});
		const dialog = await vi.waitFor(() => {
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog?.textContent).toContain(
				"The supporting records could not be loaded",
			);
			return dialog!;
		});
		expect(dialog.textContent).toContain(rule.text);
		expect(dialog.textContent).toContain("Approve");
		expect(
			host.querySelector('button[aria-label^="Review change"]')?.textContent,
		).toContain("Review change");
		expect(getRule.mock.calls[0]?.[0]).toEqual({ ruleId: rule.id });
		await vi.waitFor(() => {
			expect(dialog.textContent).toContain("written by member@example.test");
		});
		expect(dialog.textContent).not.toContain("No source quotes recorded.");
		expect(dialog.textContent).not.toContain("No decision history recorded.");

		await act(async () => {
			const retry = [...dialog.querySelectorAll("button")].find(
				(button) => button.textContent === "Try again",
			);
			expect(retry).toBeDefined();
			retry?.click();
		});
		await vi.waitFor(() => {
			expect(dialog.textContent).not.toContain(
				"The supporting records could not be loaded",
			);
			expect(dialog.textContent).toContain("No source quotes recorded.");
		});
		expect(listLessons).toHaveBeenCalledTimes(2);
		expect(listRules).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("opens the full approval queue even from a filtered page of personal rules", async () => {
	listRules.mockResolvedValue({ rules: [], nextOffset: null });
	listLessons.mockResolvedValue({ lessons: [] });
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const onSearch = vi.fn();
	const search = memorySearchSchema.parse({
		tab: "rules",
		q: "unrelated",
		ruleScope: "personal",
		ruleState: "active",
		page: 2,
	});
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MemoryBrowser search={search} onSearch={onSearch} />
				</QueryClientProvider>,
			);
		});
		const review = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Waiting for approval",
		);
		await act(async () => review?.click());
		expect(onSearch).toHaveBeenCalledWith({
			q: "",
			ruleScope: "all",
			ruleState: "pending",
			page: 0,
			detail: "",
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});

it("opens the rule editor with the latest text after a prop update", async () => {
	const rule: Rule = {
		id: "rule-1",
		text: "Keep decision records",
		scope: "personal",
		ownerUserId: null,
		origin: "written",
		state: "active",
		reviewStatus: null,
		revision: 1,
		reason: null,
		source: null,
		triggers: null,
		proposal: null,
		replacedProposals: [],
		held: false,
		approval: null,
		createdAt: null,
		updatedAt: null,
		history: [],
	};
	const updatedRule = { ...rule, text: "Link decision records", revision: 2 };
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const renderRule = (rule: Rule) =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemoryRuleActions rule={rule} />
				</QueryClientProvider>,
			),
		);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		const proposed = "Link decision records.\nKeep the source.";
		await renderRule({
			...rule,
			scope: "organization",
			proposal: { text: proposed, triggers: null, reason: null, source: null },
		});
		expect(host.querySelector("del")?.textContent).toBe("Keep");
		const proposedTab = [
			...host.querySelectorAll<HTMLElement>('[role="tab"]'),
		].find((tab) => tab.textContent === "Proposed");
		expect(proposedTab).toBeDefined();
		await act(async () => proposedTab?.click());
		expect(host.textContent).toContain(proposed);
		expect(host.querySelector("del")).toBeNull();
		await renderRule(updatedRule);
		await act(async () => {
			const edit = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Edit",
			);
			expect(edit).toBeDefined();
			edit?.click();
		});
		expect(host.querySelector("textarea")?.value).toBe(updatedRule.text);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
