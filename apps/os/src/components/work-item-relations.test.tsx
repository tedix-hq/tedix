import type { WorkItem } from "@tedix/api-contract/schemas/work-items";
import { renderToStaticMarkup } from "react-dom/server";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { WorkItemRelations } from "./work-item-relations";

const useQuery = vi.hoisted(() => vi.fn());
const invalidateQueries = vi.hoisted(() => vi.fn());
const api = vi.hoisted(() => ({
	setParent: vi.fn(async () => ({})),
	addRelation: vi.fn(async () => ({})),
	removeRelation: vi.fn(async () => ({ removed: true })),
}));
const picked = vi.hoisted(() => ({ onSelect: undefined as undefined | ((id: string) => void) }));
vi.mock("@tanstack/react-query", () => ({
	useQuery,
	useQueryClient: () => ({ invalidateQueries }),
	useMutation: (options: {
		mutationFn: (v: unknown) => Promise<unknown>;
		onSuccess?: () => unknown;
	}) => ({
		isPending: false,
		error: null,
		mutate: (v: unknown) =>
			void options.mutationFn(v).then(() => options.onSuccess?.()),
	}),
}));
vi.mock("@/lib/api", () => ({ osApi: { workItems: api } }));
vi.mock("@/components/work-form-pickers", () => ({
	useWorkItemOptions: () => ({
		options: [{ value: "55555555-5555-4555-8555-555555555555", label: "Other" }],
		onSearch: () => {},
	}),
}));
vi.mock("@/components/work-operations-shared", () => ({
	MutationError: () => null,
	OperationPicker: ({
		label,
		onSelect,
	}: {
		label: string;
		onSelect: (id: string) => void;
	}) => (
		<button type="button" aria-label={label} onClick={() => onSelect(OTHER)} />
	),
}));
vi.mock("@/components/kumo/checkbox", () => ({
	Checkbox: ({
		label,
		onCheckedChange,
	}: {
		label: string;
		onCheckedChange: (v: boolean) => void;
	}) => (
		<button type="button" aria-label={label} onClick={() => onCheckedChange(true)} />
	),
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: { workItems: { key: () => ["work-items"] } },
	workItemChildrenQueryOptions: () => ({ key: "children" }),
	workItemBlockersQueryOptions: () => ({ key: "blockers" }),
	workItemDetailQueryOptions: () => ({ key: "parent" }),
}));

const ID = "11111111-1111-4111-8111-111111111111";
const PARENT = "22222222-2222-4222-8222-222222222222";
const CHILD = "33333333-3333-4333-8333-333333333333";
const BLOCKER = "44444444-4444-4444-8444-444444444444";
const OTHER = "55555555-5555-4555-8555-555555555555";
const item = (parentWorkItemId: string | null) =>
	({ id: ID, parentWorkItemId, version: 4 }) as WorkItem;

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

	describe("controls", () => {
		const full = {
			parent: { data: { workItem: { title: "Big goal" } } },
			blockers: {
				data: { data: [{ id: ID, blockers: [{ id: BLOCKER, title: "Fix API" }] }] },
			},
		};
		async function mount(parentId: string | null) {
			answer(full);
			const host = document.createElement("div");
			document.body.append(host);
			await act(async () => {
				createRoot(host).render(<WorkItemRelations item={item(parentId)} />);
			});
			const click = async (match: (el: Element) => boolean) => {
				const el = [...host.querySelectorAll("button")].find(match);
				if (!el) throw new Error("control not found: " + host.innerHTML);
				await act(async () => {
					el.click();
				});
			};
			return {
				byLabel: (label: string) => click((el) => el.getAttribute("aria-label") === label),
				byText: (text: string) => click((el) => el.textContent === text),
			};
		}
		beforeEach(() => {
			vi.clearAllMocks();
		});

		it("sets and clears the parent, then refreshes", async () => {
			const ui = await mount(PARENT);
			await ui.byLabel("Part of task");
			await ui.byText("Set parent");
			expect(api.setParent).toHaveBeenCalledWith({
				id: ID,
				parentWorkItemId: OTHER,
				expectedWorkItemVersion: 4,
			});
			await ui.byText("Clear parent");
			expect(api.setParent).toHaveBeenLastCalledWith({
				id: ID,
				parentWorkItemId: null,
				expectedWorkItemVersion: 4,
			});
			expect(invalidateQueries).toHaveBeenCalledTimes(2);
		});

		it("adds a waiting-for link with verification, then refreshes", async () => {
			const ui = await mount(null);
			await ui.byLabel("Linked task");
			await ui.byLabel("Check the result before continuing");
			await ui.byText("Add link");
			expect(api.addRelation).toHaveBeenCalledWith({
				id: OTHER,
				toWorkItemId: ID,
				relationType: "blocks",
				metadata: { requiresVerification: true },
			});
			expect(invalidateQueries).toHaveBeenCalledTimes(1);
		});

		it("removes a link, then refreshes", async () => {
			const ui = await mount(null);
			await ui.byText("Remove");
			expect(api.removeRelation).toHaveBeenCalledWith({
				workItemId: BLOCKER,
				relatedWorkItemId: ID,
				kind: "blocks",
			});
			expect(invalidateQueries).toHaveBeenCalledTimes(1);
		});
	});
});
