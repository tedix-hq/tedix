import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Objective } from "@tedix/api-contract/contracts/tedi-objectives";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const api = vi.hoisted(() => ({
	create: vi.fn(),
	update: vi.fn(),
	delete: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		tediObjectives: {
			create: api.create,
			update: api.update,
			delete: api.delete,
			list: vi.fn(),
		},
		projects: { getPortfolio: vi.fn() },
	},
}));
import { osQueryKeys } from "@/lib/os-query-options";
import { GoalsOverview } from "./work-portfolio-page";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const ORG_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const GOAL: Objective = {
	id: "55555555-5555-4555-8555-555555555555",
	tediId: null,
	accountableOwnerType: "user",
	accountableOwnerId: "owner",
	orgId: ORG_ID,
	purposeCharterId: null,
	title: "Customers trust every export",
	description: null,
	approach: null,
	successCriteria: "Every export is verified.",
	constraints: null,
	type: "standing",
	status: "active",
	riskLevel: "medium",
	priority: 1,
	gateConfig: null,
	budgetConfig: null,
	progress: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: null,
	completedAt: null,
};
const RETIRED: Objective = {
	...GOAL,
	id: "66666666-6666-4666-8666-666666666666",
	title: "Retired export goal",
	status: "failed",
};

const cleanups: Array<() => void> = [];
function mount(organizationId?: string, goals: Objective[] = [GOAL]) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<GoalsOverview
					goals={goals}
					projects={[]}
					epics={[]}
					organizationId={organizationId}
				/>
			</QueryClientProvider>,
		),
	);
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
		client.clear();
	});
	return { invalidate };
}
async function flush() {
	await act(async () => {
		for (let i = 0; i < 5; i++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
function buttonByText(label: string) {
	const found = [...document.querySelectorAll<HTMLElement>("button")].find(
		(item) => item.textContent?.trim() === label,
	);
	if (!found) throw new Error(`Missing ${label}`);
	return found;
}
function type(selector: string, value: string) {
	const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(
		selector,
	)!;
	const proto =
		field instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	act(() => {
		Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(field, value);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}
function submit() {
	act(() =>
		document
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
	);
}
const goalsInvalidated = (invalidate: { mock: { calls: unknown[][] } }) =>
	invalidate.mock.calls.some(
		([filters]) =>
			JSON.stringify((filters as { queryKey: unknown }).queryKey) ===
			JSON.stringify(osQueryKeys.goals()),
	);

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset();
});
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

describe("goal management", () => {
	it("offers no controls without objective-write access", () => {
		const html = renderToStaticMarkup(
			<GoalsOverview goals={[GOAL]} projects={[]} epics={[]} />,
		);
		expect(html).toContain(GOAL.title);
		expect(html).not.toContain("New goal");
		expect(html).not.toContain("Delete");
	});

	it("creates a goal for the organization and refreshes the list", async () => {
		api.create.mockResolvedValue(GOAL);
		const { invalidate } = mount(ORG_ID);
		act(() => buttonByText("New goal").click());
		await flush();
		type("#goal-title", "  Faster onboarding  ");
		type("#goal-success", "New members ship in a day.");
		submit();
		await flush();
		expect(api.create.mock.calls[0]![0]).toEqual({
			orgId: ORG_ID,
			title: "Faster onboarding",
			successCriteria: "New members ship in a day.",
		});
		expect(goalsInvalidated(invalidate)).toBe(true);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
	});

	it("keeps the dialog open and shows the failure when creating is refused", async () => {
		api.create.mockRejectedValue(new Error("Forbidden"));
		mount(ORG_ID);
		act(() => buttonByText("New goal").click());
		await flush();
		type("#goal-title", "Faster onboarding");
		submit();
		await flush();
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(
			"Goal not created",
		);
	});

	it("edits a goal's title and status", async () => {
		api.update.mockResolvedValue({ ...GOAL, title: "Renamed" });
		const { invalidate } = mount(ORG_ID);
		act(() => buttonByText("Edit").click());
		await flush();
		expect(document.querySelector<HTMLInputElement>("#goal-title")!.value).toBe(
			GOAL.title,
		);
		type("#goal-title", "Renamed");
		act(() => document.querySelector<HTMLElement>("#goal-status")!.click());
		await flush();
		const paused = [
			...document.querySelectorAll<HTMLElement>("[role=option]"),
		].find((item) => item.textContent?.trim() === "Paused")!;
		act(() => paused.click());
		await flush();
		submit();
		await flush();
		expect(api.update.mock.calls[0]![0]).toEqual({
			id: GOAL.id,
			title: "Renamed",
			successCriteria: GOAL.successCriteria,
			status: "paused",
		});
		expect(goalsInvalidated(invalidate)).toBe(true);
	});

	it("deletes a goal after confirmation", async () => {
		api.delete.mockResolvedValue({ success: true, deletedId: GOAL.id });
		const { invalidate } = mount(ORG_ID);
		act(() => buttonByText("Delete").click());
		await flush();
		expect(api.delete).not.toHaveBeenCalled();
		act(() => buttonByText("Delete goal").click());
		await flush();
		expect(api.delete.mock.calls[0]![0]).toEqual({ id: GOAL.id });
		expect(goalsInvalidated(invalidate)).toBe(true);
	});

	it("lists a deleted goal only under retired goals, without controls", () => {
		mount(ORG_ID, [GOAL, RETIRED]);
		expect(document.body.textContent).toContain("Retired goals (1)");
		expect(
			[...document.querySelectorAll("button")].filter(
				(item) => item.textContent?.trim() === "Delete",
			),
		).toHaveLength(1);
	});
});
