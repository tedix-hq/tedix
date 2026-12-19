import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { WorkItemSpecificationEditor } from "./work-item-specification-editor";

const { updateSpecification } = vi.hoisted(() => ({
	updateSpecification: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { workItems: { updateSpecification } },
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
	vi.restoreAllMocks();
	updateSpecification.mockReset();
});

async function mount(value = item) {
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
				<WorkItemSpecificationEditor item={value} />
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
		priority: host.querySelector<HTMLButtonElement>('[role="combobox"]')!,
		submit: host.querySelector<HTMLButtonElement>('button[type="submit"]')!,
		rerender: (next: WorkItem) =>
			act(async () => {
				root.render(
					<QueryClientProvider client={client}>
						<WorkItemSpecificationEditor item={next} />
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
		host
			.querySelector("form")!
			.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
}

it("saves a trimmed title with the exact loaded Work version and reports success", async () => {
	updateSpecification.mockResolvedValue({ ...item, version: 38 });
	const view = await mount();
	const invalidate = vi.spyOn(view.client, "invalidateQueries");
	await edit(view.title, "  Review Cedar evidence  ");
	await edit(
		view.description,
		"  Preserve description whitespace.\nSecond line.  ",
	);
	await submit(view.host);
	expect(updateSpecification).toHaveBeenCalledExactlyOnceWith({
		id: item.id,
		title: "Review Cedar evidence",
		description: "  Preserve description whitespace.\nSecond line.  ",
		priority: "high",
		expectedWorkItemVersion: 37,
	});
	expect(invalidate).toHaveBeenCalledExactlyOnceWith({
		queryKey: osQuery.workItems.key(),
	});
	expect(view.host.querySelector('[aria-live="polite"]')?.textContent).toBe(
		"Task details saved.",
	);
});

it.each(["Access denied", "Conflict: Work Item version changed"])(
	"retains the draft after %s and retries with the loaded version",
	async (message) => {
		updateSpecification.mockRejectedValueOnce(new Error(message));
		const view = await mount({ ...item, description: null });
		expect(view.description.value).toBe("");
		await edit(view.title, "  Unsaved Cedar title  ");
		await edit(view.description, "Unsaved description\nwith detail");
		await submit(view.host);
		expect(view.title.value).toBe("  Unsaved Cedar title  ");
		expect(view.description.value).toBe("Unsaved description\nwith detail");
		expect(view.priority.textContent).toContain("High");
		expect(view.host.querySelector('[role="alert"]')?.textContent).toContain(
			message,
		);
		expect(view.host.querySelector('[aria-live="polite"]')).toBeNull();
		expect(view.submit.disabled).toBe(false);
		updateSpecification.mockResolvedValueOnce({ ...item, version: 38 });
		await submit(view.host);
		expect(updateSpecification).toHaveBeenCalledTimes(2);
		expect(updateSpecification.mock.calls[1]![0]).toEqual(
			updateSpecification.mock.calls[0]![0],
		);
		expect(updateSpecification.mock.calls[1]![0].expectedWorkItemVersion).toBe(
			37,
		);
		expect(view.host.querySelector('[aria-live="polite"]')?.textContent).toBe(
			"Task details saved.",
		);
	},
);

it("keeps the loaded version when another edit refetches the Work, then loads the latest on request", async () => {
	updateSpecification.mockRejectedValueOnce(
		new Error("Conflict: Work Item version changed"),
	);
	const view = await mount();
	await edit(view.title, "My stale title");
	const newer = { ...item, title: "Their title", version: 38 };
	await view.rerender(newer);
	expect(view.title.value).toBe("My stale title");
	expect(view.host.textContent).toContain(
		"Someone changed this task after you opened the form.",
	);
	await submit(view.host);
	expect(updateSpecification.mock.calls[0]![0].expectedWorkItemVersion).toBe(
		37,
	);
	const loadLatest = [...view.host.querySelectorAll("button")].find(
		(button) => button.textContent === "Load latest details",
	)!;
	await act(async () => loadLatest.click());
	expect(view.title.value).toBe("Their title");
	expect(view.host.textContent).not.toContain("Someone changed this task");
	updateSpecification.mockResolvedValueOnce({ ...newer, version: 39 });
	await submit(view.host);
	expect(updateSpecification.mock.calls[1]![0]).toMatchObject({
		title: "Their title",
		expectedWorkItemVersion: 38,
	});
	await view.rerender({ ...newer, version: 39 });
	expect(view.host.textContent).not.toContain("Someone changed this task");
	expect(view.host.querySelector('[aria-live="polite"]')?.textContent).toBe(
		"Task details saved.",
	);
});
