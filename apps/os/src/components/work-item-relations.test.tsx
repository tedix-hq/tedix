import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { WorkItemRelations } from "./work-item-relations";

const useQuery = vi.hoisted(() => vi.fn());
vi.mock("@tanstack/react-query", () => ({ useQuery }));
vi.mock("@/lib/os-query-options", () => ({
	workItemChildrenQueryOptions: () => ({ key: "children" }),
	workItemBlockersQueryOptions: () => ({ key: "blockers" }),
	workItemDetailQueryOptions: () => ({ key: "parent" }),
}));

const ID = "11111111-1111-4111-8111-111111111111";
const PARENT = "22222222-2222-4222-8222-222222222222";
const CHILD = "33333333-3333-4333-8333-333333333333";
const BLOCKER = "44444444-4444-4444-8444-444444444444";
const item = (parentWorkItemId: string | null) =>
	({ id: ID, parentWorkItemId }) as WorkItem;

function answer(by: Record<string, unknown>) {
	useQuery.mockImplementation((options: { key: string }) => ({
		isPending: false,
		isError: false,
		...((by[options.key] as object) ?? { data: { data: [] } }),
	}));
}

describe("WorkItemRelations", () => {
	it("links the parent, sub-tasks with status and blockers", () => {
		answer({
			parent: {
				data: { workItem: { title: "Big goal", disposition: "accepted" } },
			},
			children: {
				data: {
					data: [{ id: CHILD, title: "Small step", disposition: "completed" }],
				},
			},
			blockers: {
				data: {
					data: [{ id: ID, blockers: [{ id: BLOCKER, title: "Fix API" }] }],
				},
			},
		});
		const html = renderToStaticMarkup(
			<WorkItemRelations item={item(PARENT)} />,
		);
		expect(html).toContain(`/work/items/${PARENT}`);
		expect(html).toContain("Big goal");
		expect(html).toContain(`/work/items/${CHILD}`);
		expect(html).toContain("Completed");
		expect(html).toContain(`/work/items/${BLOCKER}`);
		expect(html).toContain("Fix API");
	});

	it("shows nothing for an item without relations", () => {
		answer({});
		expect(renderToStaticMarkup(<WorkItemRelations item={item(null)} />)).toBe(
			"",
		);
	});
});
