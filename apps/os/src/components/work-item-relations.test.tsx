import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { WorkItemRelations } from "./work-item-relations";

const workItems = vi.hoisted(() => ({
	addRelation: vi.fn(),
	removeRelation: vi.fn(),
	getById: vi.fn(),
	list: vi.fn(),
	listRelations: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => ({
	...(await original<typeof import("@/lib/api")>()),
	osApi: { workItems },
}));

vi.mock("@/components/work-form-pickers", () => ({
	useWorkItemOptions: () => ({
		options: [{ value: "reference", label: "Review the brief" }],
		status: "ready",
	}),
}));

it("shows a newly added reference and removes it by task title without changing blockers", async () => {
	const item = { id: "current", title: "Send the brief" } as WorkItem;
	const reference = { id: "reference", title: "Review the brief" };
	let linked = false;
	workItems.list.mockImplementation(async ({ idPrefix }) => ({
		data: idPrefix
			? [
					{
						id: item.id,
						blockers: [{ id: "blocker", title: "Write the brief" }],
					},
				]
			: [],
	}));
	workItems.listRelations.mockImplementation(async () => ({
		relations: linked
			? [
					{
						fromWorkItemId: item.id,
						toWorkItemId: reference.id,
						relationType: "references",
					},
				]
			: [],
		truncated: false,
	}));
	workItems.getById.mockResolvedValue({ workItem: reference });
	workItems.addRelation.mockImplementation(async () => {
		linked = true;
	});
	workItems.removeRelation.mockImplementation(async () => {
		linked = false;
	});

	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.body.appendChild(document.createElement("div"));
	const root = createRoot(host);
	const findText = (selector: string, text: string) =>
		[...document.querySelectorAll<HTMLElement>(selector)].find(
			(element) => element.textContent?.trim() === text,
		);
	const click = async (element: HTMLElement | null | undefined) => {
		expect(element).toBeTruthy();
		await act(async () => element?.click());
	};

	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemRelations item={item} />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() =>
			expect(
				host.querySelector('button[aria-label="Remove Write the brief"]'),
			).toBeTruthy(),
		);
		expect(findText("h3", "Related to")).toBeUndefined();

		await click(host.querySelector('[aria-label="Kind of link"]'));
		await click(findText('[role="option"]', "Related to"));
		await click(host.querySelector('[aria-label="Linked task"]'));
		await click(findText('[role="option"]', reference.title));
		await click(findText("button", "Add link"));
		expect(workItems.addRelation).toHaveBeenCalledExactlyOnceWith({
			id: item.id,
			toWorkItemId: reference.id,
			relationType: "references",
		});

		const removeReference = () =>
			host.querySelector<HTMLButtonElement>(
				'button[aria-label="Remove Review the brief"]',
			);
		await vi.waitFor(() => expect(removeReference()?.disabled).toBe(false));
		const relatedGroup = findText("h3", "Related to")?.parentElement;
		expect(relatedGroup?.querySelector("a")?.textContent).toBe(reference.title);
		expect(relatedGroup?.contains(removeReference())).toBe(true);

		await click(removeReference());
		expect(workItems.removeRelation).toHaveBeenCalledExactlyOnceWith({
			workItemId: item.id,
			relatedWorkItemId: reference.id,
			kind: "references",
		});
		await vi.waitFor(() =>
			expect(findText("h3", "Related to")).toBeUndefined(),
		);
		expect(removeReference()).toBeNull();
		expect(
			host.querySelector('button[aria-label="Remove Write the brief"]'),
		).toBeTruthy();
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
