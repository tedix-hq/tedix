import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { workItemDetailQueryOptions } from "@/lib/query-options/work-detail";
import { WorkItemSpecificationEditor } from "./work-item-specification-editor";

const { updateSpecification } = vi.hoisted(() => ({
	updateSpecification: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		workItems: { updateSpecification, getById: vi.fn(), list: vi.fn() },
		osWorkspaces: { workspaces: { list: vi.fn(), get: vi.fn() } },
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const item: WorkItem = {
	id: "11111111-1111-4111-8111-111111111111",
	orgId: "22222222-2222-4222-8222-222222222222",
	title: "Review Cedar launch",
	description: "Keep the launch evidence together.",
	priority: "high",
	version: 37,
	disposition: "accepted",
	workKind: "coding",
	riskLevel: "medium",
	reviewPolicy: "check",
	handedInAt: null,
	handedInAttemptId: null,
	reviewOfWorkItemId: null,
	reviewWorkItemId: null,
	reviewDueAt: null,
	reviewRound: 0,
	acceptanceContract: null,
	requiredCapabilities: [],
	requiredAuthorities: [],
	objectiveId: null,
	workClass: null,
	purposeExceptionExpiresAt: null,
	projectId: null,
	parentWorkItemId: null,
	executorType: null,
	executorId: null,
	dispatchState: null,
	delegationDepth: null,
	maxAttempts: null,
	rootWorkItemId: null,
	rootGoal: null,
	budgetShareMicros: null,
	sourceSessionKey: null,
	sourceIntentId: null,
	accountableOwnerType: null,
	accountableOwnerId: null,
	stewardType: null,
	stewardId: null,
	reviewerType: null,
	reviewerId: null,
	dueDate: null,
	deadline: null,
	startAt: null,
	durationDays: null,
	provenance: null,
	metadata: null,
	admissionSpecRevision: "cedar-specification-v37",
	createdAt: "2026-10-01T00:00:00Z",
	updatedAt: null,
	acceptedAt: null,
	completedAt: null,
	cancelledAt: null,
	landedAt: null,
};

const mounts: { root: Root; host: HTMLDivElement; client: QueryClient }[] = [];
afterEach(() => {
	for (const { root, host, client } of mounts.splice(0)) {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
	updateSpecification.mockReset();
});

async function mount(value = item, tediRunActive = false) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { mutations: { retry: false } },
	});
	mounts.push({ root, host, client });
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<WorkItemSpecificationEditor
					item={value}
					tediRunActive={tediRunActive}
				/>
			</QueryClientProvider>,
		);
	});
	if (host.querySelector("button"))
		await act(async () => host.querySelector("button")!.click());
	return {
		host,
		client,
		title: host.querySelector("input")!,
		description: host.querySelector("textarea")!,
		rerender: (next: WorkItem) =>
			act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkItemSpecificationEditor
							item={next}
							tediRunActive={tediRunActive}
						/>
					</QueryClientProvider>,
				);
			}),
	};
}

async function edit(
	field: HTMLInputElement | HTMLTextAreaElement,
	value: string,
) {
	await act(async () => {
		const prototype =
			field instanceof HTMLInputElement
				? HTMLInputElement.prototype
				: HTMLTextAreaElement.prototype;
		Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(
			field,
			value,
		);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

async function submit(host: HTMLElement) {
	await act(async () => {
		host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

it.each([true, false])(
	"shows the earlier-text warning only for a text edit during a tedi run (changed: %s)",
	async (changed) => {
		const title = changed ? "Name one tree and one bird" : item.title;
		updateSpecification.mockResolvedValueOnce({ ...item, title, version: 38 });
		const view = await mount(item, true);
		await edit(view.title, title);
		await submit(view.host);
		expect(view.host.querySelector('[aria-live="polite"]')?.textContent).toBe(
			changed
				? "Task details saved. The agent is working from the earlier task text."
				: "Task details saved.",
		);
	},
);

it("preserves the draft on access denial and refreshes Work only after a successful retry", async () => {
	updateSpecification
		.mockRejectedValueOnce(new Error("Access denied"))
		.mockResolvedValueOnce({ ...item, version: 38 });
	const view = await mount({ ...item, description: null });
	const listKey = osQuery.workItems.list.key();
	view.client.setQueryData(listKey, [item]);
	const description = "  Preserve description whitespace.\nSecond line.  ";
	await edit(view.title, "  Review Cedar evidence  ");
	await edit(view.description, description);
	await submit(view.host);
	expect(updateSpecification).toHaveBeenCalledExactlyOnceWith({
		id: item.id,
		title: "Review Cedar evidence",
		description,
		priority: item.priority,
		expectedWorkItemVersion: item.version,
	});
	expect(view.title.value).toBe("  Review Cedar evidence  ");
	expect(view.description.value).toBe(description);
	expect(view.host.querySelector('[role="alert"]')?.textContent).toContain(
		"Access denied",
	);
	expect(view.host.querySelector('[aria-live="polite"]')).toBeNull();
	expect(view.client.getQueryState(listKey)?.isInvalidated).toBe(false);

	await submit(view.host);
	expect(updateSpecification).toHaveBeenCalledTimes(2);
	expect(updateSpecification.mock.calls[1]).toEqual(
		updateSpecification.mock.calls[0],
	);
	expect(view.client.getQueryState(listKey)?.isInvalidated).toBe(true);
	expect(view.host.querySelector('[role="alert"]')).toBeNull();
	expect(
		view.host.querySelector('[aria-live="polite"]')?.textContent,
	).toBeTruthy();
});

it("follows a change made elsewhere while nothing has been typed", async () => {
	updateSpecification.mockResolvedValueOnce({ ...item, version: 39 });
	const view = await mount();
	await view.rerender({ ...item, title: "Their title", version: 38 });
	expect(view.title.value).toBe("Their title");
	expect(view.host.querySelector('[data-variant="warning"]')).toBeNull();
	await submit(view.host);
	expect(updateSpecification.mock.calls[0]![0]).toMatchObject({
		title: "Their title",
		expectedWorkItemVersion: 38,
	});
});

it("refreshes the task after a rejected stale save without replacing the draft until asked", async () => {
	updateSpecification.mockRejectedValueOnce({
		code: "CONFLICT",
		data: { savedByName: "Morgan Reed" },
	});
	const view = await mount();
	await edit(view.title, "My stale title");
	const taskKey = workItemDetailQueryOptions(item.id).queryKey;
	view.client.setQueryData(taskKey, {
		workItem: item,
		comments: [],
		commentsNextCursor: null,
		commentCount: 0,
		project: null,
		epics: [],
		evidence: [],
		evidenceNextCursor: null,
	});
	await submit(view.host);
	expect(updateSpecification.mock.calls[0]![0].expectedWorkItemVersion).toBe(
		37,
	);
	expect(view.client.getQueryState(taskKey)?.isInvalidated).toBe(true);
	expect(view.host.textContent).toContain(
		"Morgan Reed saved changes to this task before your save.",
	);
	const newer = { ...item, title: "Their title", version: 38 };
	await view.rerender(newer);
	expect(view.title.value).toBe("My stale title");
	expect(view.host.textContent).toContain("Copy any edits you want to keep");
	const loadLatest = view.host.querySelector<HTMLButtonElement>(
		'[data-variant="warning"] button',
	)!;
	await act(async () => loadLatest.click());
	expect(view.title.value).toBe("Their title");
	expect(view.host.querySelector('[data-slot="alert"]')).toBeNull();
	updateSpecification.mockResolvedValueOnce({ ...newer, version: 39 });
	await submit(view.host);
	expect(updateSpecification.mock.calls[1]![0]).toMatchObject({
		title: "Their title",
		expectedWorkItemVersion: 38,
	});
	await view.rerender({ ...newer, version: 39 });
	expect(view.host.querySelector('[data-slot="alert"]')).toBeNull();
	expect(
		view.host.querySelector('[aria-live="polite"]')?.textContent,
	).toBeTruthy();
});

it("clears the saved due date without writing the schedule or hard deadline", async () => {
	const value = {
		...item,
		disposition: "proposed" as const,
		dueDate: "2026-12-28",
		deadline: "2027-01-02",
		startAt: "2026-12-25T00:00:00Z",
		durationDays: 2,
	};
	const view = await mount(value);
	const clear = view.host.querySelector<HTMLButtonElement>(
		'[aria-label="Clear Due date"]',
	)!;
	expect(clear).toBeTruthy();
	await act(async () => clear.click());
	updateSpecification.mockResolvedValueOnce({
		...value,
		version: 38,
		dueDate: null,
	});
	await submit(view.host);
	expect(updateSpecification).toHaveBeenCalledExactlyOnceWith({
		id: item.id,
		title: item.title,
		description: item.description,
		priority: item.priority,
		dueDate: null,
		expectedWorkItemVersion: 37,
	});
	expect(view.host.textContent).toContain("No due date");
});

it("shows a save error if the response still has the old due date", async () => {
	const value = { ...item, dueDate: "2027-01-16" };
	const view = await mount(value);
	const clear = view.host.querySelector<HTMLButtonElement>(
		'[aria-label="Clear Due date"]',
	)!;
	await act(async () => clear.click());
	updateSpecification.mockResolvedValueOnce(value);
	await submit(view.host);
	expect(view.host.textContent).toContain("The due date could not be saved.");
	expect(view.host.textContent).not.toContain("Task details saved.");
});
