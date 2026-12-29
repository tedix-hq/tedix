import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { SkillActionDialogs } from "./skill-action-dialogs";
import { SkillPrimaryAction } from "./skill-primary-action";
import { useSkillActions } from "./use-skill-actions";

const { runWorkflow } = vi.hoisted(() => ({ runWorkflow: vi.fn() }));

vi.mock("@tanstack/react-router", () => ({
	Link: () => null,
	useNavigate: () => vi.fn(),
	useSearch: () => false,
}));
vi.mock("@/lib/api", () => ({ osApi: { skills: { runWorkflow } } }));
vi.mock("@/lib/os-query-options", () => ({ osQueryKeys: {} }));
vi.mock("@/lib/query-options/skills", () => ({
	skillCatalogPagesQueryOptions: () => ({
		queryKey: ["skills"],
		queryFn: async () => ({ entries: [], total: 0 }),
		initialPageParam: 0,
		getNextPageParam: () => undefined,
	}),
}));
vi.mock("@/lib/query-options/tedis", () => ({
	tediRosterQueryOptions: () => ({
		queryKey: ["tedis"],
		queryFn: async () => ({ data: [] }),
	}),
}));
vi.mock("@/lib/tedi-permissions", () => ({
	useCanManageTedis: () => true,
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const skill: SkillEntry = {
	id: "draft",
	tediId: "my-tedi",
	organizationId: "example-org",
	title: "Draft workflow",
	content: "Run the example workflow.",
	revision: 2,
	lifecycleState: "draft",
	paceLayer: "innovation",
	visibility: "org",
	successCount: 0,
	failureCount: 0,
	files: { "scripts/workflow.ts": "export default {}" },
};

function SkillActionsHarness() {
	const actions = useSkillActions({
		skillId: skill.id,
		skill,
		usedBy: undefined,
		draft: null,
		isDraft: true,
		isOwnerOrAdmin: true,
		canTurnBackOn: true,
	});
	return (
		<>
			<SkillPrimaryAction actions={actions} />
			<SkillActionDialogs skill={skill} actions={actions} />
		</>
	);
}

it("offers the Team resume link when the draft test is refused because its tedi is paused", async () => {
	runWorkflow.mockRejectedValue({
		code: "CONFLICT",
		data: { reason: "tedi_paused" },
	});
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient();
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<SkillActionsHarness />
				</QueryClientProvider>,
			);
		});
		const testRun = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Test run",
		);
		expect(testRun).toBeDefined();
		await act(async () => testRun?.click());
		const dialog = document.body.querySelector('[role="dialog"]');
		expect(dialog?.textContent).toContain("Test run of Draft workflow");
		expect(dialog?.textContent).toContain(
			"A test can make the same changes as a normal run",
		);
		await act(async () => dialog?.querySelector("form")?.requestSubmit());
		expect(runWorkflow).toHaveBeenCalledWith(
			expect.objectContaining({
				certification: true,
				tediId: "my-tedi",
			}),
		);
		await act(async () => {
			await new Promise((done) => setTimeout(done, 0));
		});
		expect(
			dialog?.querySelector('[role="alert"] a[href="/team"]')?.textContent,
		).toBe("Resume it in Team");
	} finally {
		await act(async () => root.unmount());
		container.remove();
	}
});
