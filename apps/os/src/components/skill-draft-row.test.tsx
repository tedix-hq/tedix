import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillWorkflowDraftRow } from "./skill-draft-row";

const reads = vi.hoisted(() => ({
	runs: vi.fn(),
	run: vi.fn(),
	artifacts: vi.fn(),
	toolCalls: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/os-query-options", () => ({ osQueryKeys: {} }));
vi.mock("./skill-draft-actions", () => ({ WorkshopDraftActions: () => null }));
vi.mock("@/lib/query-options/skills", () => ({
	skillRunsQueryOptions: (id: string) => ({
		queryKey: ["runs", id],
		queryFn: reads.runs,
	}),
	skillRunStatusQueryOptions: (id: string) => ({
		queryKey: ["run", id],
		queryFn: reads.run,
	}),
	skillRunToolCallsQueryOptions: (id: string) => ({
		queryKey: ["toolCalls", id],
		queryFn: reads.toolCalls,
	}),
}));
vi.mock("@/lib/query-options/runs", () => ({
	runArtifactsQueryOptions: (id: string) => ({
		queryKey: ["artifacts", id],
		queryFn: reads.artifacts,
	}),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const baseline = { id: "skill", revision: 1 } as SkillEntry;
const draft = {
	id: "draft",
	title: "Draft",
	revision: 2,
	sourceRevision: 1,
} as SkillEntry;
const run = {
	id: "test-run",
	skillRevision: draft.revision,
	status: "completed",
	result: { certification: { passed: true } },
};
const results = {
	runs: { runs: [run] },
	run,
	artifacts: { artifacts: [] },
	toolCalls: { toolCalls: [] },
};

it.each([
	["runs", "Test runs"],
	["run", "Test run"],
	["artifacts", "Test records"],
	["toolCalls", "Test calls"],
] as const)(
	"retries the failed %s read before enabling draft actions",
	async (failed, label) => {
		for (const key of Object.keys(reads) as (keyof typeof reads)[]) {
			reads[key].mockReset().mockResolvedValue(results[key]);
		}
		const recovery = Promise.withResolvers<unknown>();
		reads[failed]
			.mockRejectedValueOnce(new Error("Read failed"))
			.mockReturnValueOnce(recovery.promise);

		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const button = (name: RegExp) =>
			[...container.querySelectorAll("button")].find((item) =>
				name.test(item.textContent ?? ""),
			);
		const expectActionsDisabled = () => {
			expect(button(/^Test( again)?$/)?.disabled).toBe(true);
			expect(button(/^Adopt$/)?.disabled).toBe(true);
		};
		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<SkillWorkflowDraftRow
							draft={draft}
							baseline={baseline}
							onActivated={vi.fn()}
						/>
					</QueryClientProvider>,
				);
			});
			await vi.waitFor(() => {
				expect(container.textContent).toContain(`${label} could not be loaded`);
			});
			expect(container.textContent).not.toMatch(/Not tested yet|Test passed/);
			expectActionsDisabled();
			const retry = button(/^Try again$/);
			expect(retry).toBeDefined();
			await act(async () => retry?.click());
			expect(reads[failed]).toHaveBeenCalledTimes(2);
			expectActionsDisabled();
			expect(container.textContent).not.toMatch(/Not tested yet|Test passed/);

			await act(async () => recovery.resolve(results[failed]));
			await vi.waitFor(() => {
				expect(container.textContent).toContain("Test passed");
				expect(button(/^Test again$/)?.disabled).toBe(false);
				expect(button(/^Adopt$/)?.disabled).toBe(false);
			});
		} finally {
			await act(async () => root.unmount());
			client.clear();
			container.remove();
		}
	},
);
