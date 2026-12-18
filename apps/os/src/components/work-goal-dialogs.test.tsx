import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { DeleteGoalDialog, GoalFormDialog } from "./work-goal-dialogs";

const { createGoal, deleteGoal } = vi.hoisted(() => ({
	createGoal: vi.fn(),
	deleteGoal: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tediObjectives: { create: createGoal, delete: deleteGoal, update: vi.fn() },
		projects: {},
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const goal: Objective = {
	id: "goal-1",
	tediId: null,
	accountableOwnerType: "user",
	accountableOwnerId: "user-1",
	orgId: "org-1",
	purposeCharterId: null,
	title: "Ship the guide",
	description: null,
	approach: null,
	successCriteria: null,
	constraints: null,
	type: "one_time",
	status: "active",
	riskLevel: "low",
	priority: 0,
	gateConfig: null,
	budgetConfig: null,
	progress: null,
	createdAt: "2026-12-18T00:00:00Z",
	updatedAt: null,
	completedAt: null,
};

it.each([
	{
		label: "Create goal",
		write: createGoal,
		input: { orgId: goal.orgId, title: goal.title },
	},
	{ label: "Delete goal", write: deleteGoal, input: { id: goal.id } },
])(
	"$label cannot be submitted twice while the list refreshes",
	async ({ label, write, input }) => {
		write.mockReset().mockResolvedValue(goal);
		const client = new QueryClient();
		const refresh = Promise.withResolvers<void>();
		const invalidate = vi
			.spyOn(client, "invalidateQueries")
			.mockReturnValue(refresh.promise);
		const host = document.body.appendChild(document.createElement("div"));
		const root = createRoot(host);
		const isCreate = label === "Create goal";

		function DialogUnderTest() {
			const [open, setOpen] = useState(true);
			const onClose = () => setOpen(false);
			if (!open) return null;
			return isCreate ? (
				<GoalFormDialog organizationId={goal.orgId} onClose={onClose} />
			) : (
				<DeleteGoalDialog goal={goal} onClose={onClose} />
			);
		}

		try {
			await act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<DialogUnderTest />
					</QueryClientProvider>,
				);
			});
			const dialog = document.querySelector(
				'[role="dialog"], [role="alertdialog"]',
			)!;
			const form = dialog.querySelector("form");
			if (isCreate) {
				const title = dialog.querySelector<HTMLInputElement>("#goal-title")!;
				await act(async () => {
					Object.getOwnPropertyDescriptor(
						HTMLInputElement.prototype,
						"value",
					)!.set!.call(title, goal.title);
					title.dispatchEvent(new Event("input", { bubbles: true }));
				});
			}
			const button = [...dialog.querySelectorAll("button")].find(
				(button) => button.textContent === label,
			)!;
			await act(async () => {
				button.click();
				button.click();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			expect(invalidate).toHaveBeenCalled();
			expect(dialog.isConnected).toBe(true);
			expect(button.matches(':disabled, [aria-disabled="true"]')).toBe(true);
			await act(async () => {
				button.click();
				form?.dispatchEvent(
					new Event("submit", { bubbles: true, cancelable: true }),
				);
			});
			expect(write).toHaveBeenCalledExactlyOnceWith(input, expect.anything());

			await act(async () => refresh.resolve());
			expect(dialog.isConnected).toBe(false);
		} finally {
			await act(async () => root.unmount());
			host.remove();
			client.clear();
		}
	},
);
