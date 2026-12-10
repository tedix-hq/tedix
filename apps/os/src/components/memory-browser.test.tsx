import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import type { AgentLessonEntry } from "@tedix/api-contract/schemas/agent-session-lessons";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import { osApi } from "@/lib/api";
import { memorySearchSchema, type MemorySearch } from "@/lib/memory-browser";
import { MemoryBrowser, MemoryRuleDetails } from "./memory-browser";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/lib/api", () => ({
	osApi: {
		rules: {
			list: vi.fn(),
			create: vi.fn(),
			update: vi.fn(),
			retire: vi.fn(),
			restore: vi.fn(),
			approve: vi.fn(),
		},
		agentTurnTriage: {
			listLessons: vi.fn(),
			getLessonEffectiveness: vi.fn(),
		},
		memoryGraph: {
			browse: vi.fn(),
			listDomains: vi.fn(),
			optimize: { backlog: vi.fn() },
		},
		knowledge: { list: vi.fn() },
		rationaleRecords: { list: vi.fn() },
	},
}));

const lesson: AgentLessonEntry = {
	id: "fixture-rule",
	text: "Keep status updates concise.",
	addedAt: null,
	learnedFrom: { replies: 2, lastReplyAt: null, fromCaller: true },
	evidence: {
		version: 1,
		state: "live",
		supportCount: 2,
		sources: [
			{
				id: "correction-1",
				kind: "correction",
				quote: "Keep status updates concise.",
			},
			{
				id: "decision-2",
				kind: "decision",
				quote: "Include evidence when it matters.",
			},
		],
	},
};

describe("Memory rule evidence", () => {
	it("shows identical rule text once and keeps every source in a closed disclosure", () => {
		const html = renderToStaticMarkup(<MemoryRuleDetails lesson={lesson} />);
		const root = document.createElement("div");
		root.innerHTML = html;
		expect(
			root.textContent?.match(/Keep status updates concise\./g),
		).toHaveLength(1);
		expect(root.querySelector("[aria-expanded=false]")?.textContent).toContain(
			"Evidence",
		);
		// Expandable content stays mounted for source inspection and copying.
		expect(root.textContent).toContain("correction-1");
		expect(root.textContent).toContain("decision-2");
		expect(root.textContent).toContain("Include evidence when it matters.");
	});
	it("only deduplicates whitespace differences, retaining distinct wording", () => {
		const html = renderToStaticMarkup(
			<MemoryRuleDetails
				lesson={{
					...lesson,
					evidence: {
						...lesson.evidence!,
						sources: [
							{
								id: "same",
								kind: "correction",
								quote: " Keep status\nupdates concise. ",
							},
							{
								id: "different",
								kind: "decision",
								quote: "Keep status updates Concise.",
							},
						],
					},
				}}
			/>,
		);
		expect(html).not.toContain("Keep status\nupdates concise.");
		expect(html).toContain("Keep status updates Concise.");
	});
	it("explains missing sources and decision history", () => {
		const html = renderToStaticMarkup(
			<MemoryRuleDetails
				lesson={{ ...lesson, evidence: null, learnedFrom: null }}
			/>,
		);
		expect(html).toContain("No source quotes recorded.");
		expect(html).toContain("No decision history recorded.");
	});
});

describe("Rules tab", () => {
	it("writes a team rule that waits for approval, then approves and retires it at its revision", async () => {
		let rule: Rule | null = null;
		const set = (patch: Partial<Rule>) => (rule = { ...rule!, ...patch });
		vi.mocked(osApi.rules.list).mockImplementation(async () => ({
			rules: rule ? [rule] : [],
			nextOffset: null,
		}));
		vi.mocked(osApi.agentTurnTriage.listLessons).mockResolvedValue({
			lessons: [],
		});
		const emptyArm = { sessions: 0, corrections: 0, rate: null };
		vi.mocked(osApi.agentTurnTriage.getLessonEffectiveness).mockResolvedValue({
			organizationId: "test-org",
			since: "2026-11-12",
			holdoutPercent: 10,
			overall: { delivered: emptyArm, holdout: emptyArm },
			weeks: [],
			lessons: [],
			truncated: false,
		});
		vi.mocked(osApi.rules.create).mockImplementation(async (input) => {
			rule = {
				id: "00000000-0000-4000-8000-000000000001",
				text: input.text,
				scope: input.scope,
				ownerUserId: null,
				origin: "written",
				state: "pending",
				reviewStatus: "pending",
				revision: 1,
				reason: null,
				source: null,
				createdAt: "2026-12-10T10:00:00.000Z",
				updatedAt: "2026-12-10T10:00:00.000Z",
				history: [],
			};
			return rule;
		});
		vi.mocked(osApi.rules.approve).mockImplementation(async () =>
			set({ state: "active", reviewStatus: "confirmed", revision: 2 }),
		);
		vi.mocked(osApi.rules.retire).mockImplementation(async () =>
			set({ state: "retired", revision: 3 }),
		);
		function Harness() {
			const [search, setSearch] = useState<MemorySearch>(
				memorySearchSchema.parse({ tab: "rules" }),
			);
			return (
				<MemoryBrowser
					search={search}
					onSearch={(patch) =>
						setSearch((current) => ({ ...current, ...patch }))
					}
				/>
			);
		}
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const flush = () =>
			act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 20));
			});
		const button = (label: string) =>
			Array.from(document.body.querySelectorAll("button")).find(
				(candidate) => candidate.textContent === label,
			);
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<Harness />
					</QueryClientProvider>,
				),
			);
			await flush();
			const textarea = host.querySelector<HTMLTextAreaElement>(
				'textarea[aria-label="Rule text"]',
			)!;
			await act(async () => {
				Object.getOwnPropertyDescriptor(
					HTMLTextAreaElement.prototype,
					"value",
				)!.set!.call(textarea, "Link the Work Item in every update.");
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
			});
			await act(async () => button("Add team rule")!.click());
			await flush();
			expect(osApi.rules.create).toHaveBeenCalledWith(
				{ text: "Link the Work Item in every update.", scope: "organization" },
				expect.anything(),
			);
			expect(host.textContent).toContain("pending · written");
			await act(async () =>
				host
					.querySelector<HTMLElement>('button[aria-label^="Open details"]')!
					.click(),
			);
			await act(async () => button("Approve")!.click());
			await flush();
			expect(osApi.rules.approve).toHaveBeenCalledWith(
				{ ruleId: "00000000-0000-4000-8000-000000000001", expectedRevision: 1 },
				expect.anything(),
			);
			expect(host.textContent).toContain("active · written");
			expect(button("Approve")).toBeUndefined();
			await act(async () => button("Retire")!.click());
			await flush();
			expect(osApi.rules.retire).toHaveBeenCalledWith(
				{ ruleId: "00000000-0000-4000-8000-000000000001", expectedRevision: 2 },
				expect.anything(),
			);
			expect(host.textContent).toContain("retired · written");
			expect(button("Restore")).toBeDefined();
		} finally {
			await act(async () => root.unmount());
			host.remove();
			client.clear();
		}
	});
});
