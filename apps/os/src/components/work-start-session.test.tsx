import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkExecutor } from "@tedix/api-contract/schemas/work-execution";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as select from "@/components/kumo/select";
import { osQuery } from "@/lib/os-query-options";
import {
	operationalContextQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { WorkExecutorChoice } from "./work-executor-choice";
import { WorkExecutorSelect } from "./work-executor-select";

const mocks = vi.hoisted(() => ({
	updateSpecification: vi.fn(),
	listAttempts: vi.fn(),
	getReadiness: vi.fn(),
}));
vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	// The oRPC client is a proxy, so replace Work procedures without spreading it.
	const workItems = new Proxy(actual.osApi.workItems, {
		get: (_target, key) =>
			mocks[key as keyof typeof mocks] ?? (() => new Promise(() => {})),
	});
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workItems" ? workItems : Reflect.get(target, key),
		}),
	};
});

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type WorkItemReadiness = z.infer<typeof WorkItemReadinessSchema>;

const id = "00000001-0000-4000-8000-000000000001";
const ready: WorkItemReadiness = {
	workItemId: id,
	state: "ready",
	ready: true,
	reasons: [],
	derivedAt: "2026-10-26T09:00:00.000Z",
	gates: [],
};
let cleanup: (() => Promise<void>) | undefined;
const noAttempts = { data: [], nextCursor: null };
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	vi.unstubAllGlobals();
	vi.resetAllMocks();
});

async function render({
	seedStatus = true,
	noComputers = false,
	locked = false,
	role = "owner",
	work: overrides = {},
}: {
	seedStatus?: boolean;
	noComputers?: boolean;
	locked?: boolean;
	role?: "owner" | "member" | "admin";
	work?: Partial<WorkItem>;
} = {}) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, retryOnMount: false, staleTime: Infinity },
		},
	});
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "owner",
	} as never);
	client.setQueryData<unknown>(operationalContextQueryOptions().queryKey, {
		authority: { authType: "user", role },
	});
	if (noComputers)
		client.setQueryData(dispatcherHealthQueryOptions().queryKey, {
			data: [],
		} as never);
	if (seedStatus) {
		client.setQueryData(
			osQuery.workItems.listAttempts.queryOptions({ input: { id, limit: 1 } })
				.queryKey,
			noAttempts,
		);
		client.setQueryData(workItemReadinessQueryOptions(id).queryKey, ready);
	}
	const item = {
		id,
		version: 3,
		disposition: "accepted",
		description: "Ship the example change.",
		accountableOwnerType: "user",
		accountableOwnerId: "owner",
		executorType: "external_agent",
		executorId: "claude-code",
		dispatchState: "ready",
		metadata: {
			executor: "claude-code",
			onlyExecutor: locked,
			laneDispatch: { state: "ready" },
		},
		...overrides,
	} as unknown as WorkItem;
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkExecutorChoice
					item={item}
					comments={
						locked
							? ([3, 2].map((version) => ({
									body: `Routing hold for revision ${version}. Limit ${version}`,
									createdAt: "2026-12-27T12:00:00Z",
								})) as never)
							: undefined
					}
				/>
			</QueryClientProvider>,
		),
	);
	cleanup = async () => {
		await act(async () => root.unmount());
		container.remove();
		client.clear();
	};
	return container;
}

const button = (container: HTMLElement, label: string) =>
	[...container.querySelectorAll("button")].find(
		(row) => row.textContent === label,
	);

const assignment = (container: HTMLElement) =>
	container.querySelector<HTMLButtonElement>(
		'[aria-label="Who should do this task?"]',
	)!;

it("explains why a member cannot save Human on a posted task with automatic routing", async () => {
	const container = await render({
		role: "member",
		work: { disposition: "proposed", executorType: null, executorId: null },
	});
	const picker = assignment(container);
	expect(picker.disabled).toBe(true);
	expect(
		document.getElementById(picker.getAttribute("aria-describedby")!)
			?.textContent,
	).toContain("Only an organization owner or admin");
	expect(container.textContent).toContain(
		"the task waits for an agent on a connected computer",
	);
	expect(picker.textContent).not.toContain("A person");
	expect(mocks.updateSpecification).not.toHaveBeenCalled();
});

it("shows an admin why Human could not be saved and keeps showing the saved assignment", async () => {
	mocks.updateSpecification.mockRejectedValue(
		new Error("Work changed. Reload the task."),
	);
	const container = await render({
		role: "admin",
		work: { accountableOwnerId: "member", executorId: "any-local" },
	});
	await act(async () => assignment(container).click());
	const human = [
		...document.querySelectorAll<HTMLElement>('[role="option"]'),
	].find((option) => option.textContent === "A person");
	expect(human).toBeDefined();
	await act(async () => human!.click());
	await vi.waitFor(() =>
		expect(container.textContent).toContain("Couldn’t save the assignment"),
	);
	expect(mocks.updateSpecification).toHaveBeenCalledWith({
		id,
		expectedWorkItemVersion: 3,
		executorReference: { type: "human", id: "human" },
	});
	expect(container.textContent).toContain("Work changed. Reload the task.");
	expect(assignment(container).textContent).toContain("Any local agent");
});

describe("Set up task", () => {
	it("never offers local setup for an accepted cloud Tedi task", async () => {
		const container = await render({
			noComputers: true,
			work: { executorType: "tedi", executorId: "tedi", dispatchState: null },
		});
		expect(assignment(container).textContent).toBe("Tedi");
		expect(button(container, "Set up task")).toBeUndefined();
		await act(async () => assignment(container).click());
		expect(
			[...document.querySelectorAll('[role="option"]')].map(
				(row) => row.textContent,
			),
		).toEqual(["A person", "Tedi"]);
	});
	it("shows the current hold without carrying over the previous assignment’s limit", async () => {
		const container = await render({ locked: true, noComputers: true });
		expect(container.textContent).toContain("Limit 3");
		expect(container.textContent).not.toContain("Limit 2");
		expect(container.textContent).toContain("Any local agent");
	});
	it("offers cloud Tedi for a task no computer can take", async () => {
		mocks.updateSpecification.mockResolvedValue({});
		const container = await render({
			noComputers: true,
			work: { executorId: "any-local" },
		});
		await act(async () => button(container, "Give it to Tedi")?.click());
		expect(mocks.updateSpecification).toHaveBeenCalledExactlyOnceWith({
			id,
			expectedWorkItemVersion: 3,
			executorReference: { type: "tedi", id: "tedi" },
		});
	});
	it("names the tedi, and keeps the assignment when the picker reports no choice", async () => {
		using picker = vi.spyOn(select, "Select");
		const chosen = vi.fn();
		function Picker() {
			const [value, setValue] = useState<WorkExecutor>("any-local");
			return (
				<WorkExecutorSelect
					localAppsOptional
					value={value}
					onChange={(next) => {
						chosen(next);
						setValue(next);
					}}
				/>
			);
		}
		const container = document.createElement("div");
		document.body.append(container);
		const root = createRoot(container);
		cleanup = async () => {
			await act(async () => root.unmount());
			container.remove();
		};
		const client = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity } },
		});
		client.setQueryData<unknown>(
			osQuery.workItems.listTaskTedis.queryOptions().queryKey,
			{ data: [{ id: "tedi-1", name: "My Tedi" }], defaultTediId: "tedi-1" },
		);
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<Picker />
				</QueryClientProvider>,
			),
		);
		const onValueChange = picker.mock.lastCall![0].onValueChange!;
		Reflect.apply(onValueChange, undefined, [null]);
		Reflect.apply(onValueChange, undefined, []);
		expect(chosen).not.toHaveBeenCalled();
		expect(assignment(container).textContent).toContain("Any local agent");
		await act(async () => assignment(container).click());
		const tedi = [
			...document.querySelectorAll<HTMLElement>('[role="option"]'),
		].find((option) => option.textContent === "My Tedi");
		await act(async () => tedi!.click());
		expect(chosen).toHaveBeenCalledExactlyOnceWith("tedi");
		expect(assignment(container).textContent).toContain("My Tedi");
	});
	it("says that no computer can pick the task up instead of ready to start", async () => {
		const container = await render({ noComputers: true });
		const note = "This task is waiting for a computer with Claude Code";
		expect(container.textContent).toContain(note);
		expect(container.querySelector('a[href="/install"]')).not.toBeNull();
		await act(async () => button(container, "Set up task")?.click());
		expect(container.textContent).toContain(note);
		expect(container.textContent).not.toContain("Ready to start.");
	});

	it("queues the assigned host with the edited brief on the current version", async () => {
		mocks.updateSpecification.mockResolvedValue({});
		const container = await render();
		await act(async () => button(container, "Set up task")?.click());
		const brief = container.querySelector<HTMLTextAreaElement>(
			"textarea[aria-label='Task instructions']",
		);
		expect(brief?.value).toBe("Ship the example change.");
		await act(async () => {
			const setValue = Object.getOwnPropertyDescriptor(
				HTMLTextAreaElement.prototype,
				"value",
			)?.set;
			setValue?.call(brief, "Ship it and attach the proof.");
			brief?.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await act(async () => button(container, "Send to Claude Code")?.click());
		expect(mocks.updateSpecification).toHaveBeenCalledWith({
			id,
			expectedWorkItemVersion: 3,
			executorReference: { type: "external_agent", id: "claude-code" },
			laneDispatch: { state: "ready" },
			description: "Ship it and attach the proof.",
		});
	});

	it("loads and retries session status and the queued waiting reason independently", async () => {
		const attemptsRequest = Promise.withResolvers<typeof noAttempts>();
		const readinessRequest = Promise.withResolvers<WorkItemReadiness>();
		mocks.listAttempts
			.mockReturnValueOnce(attemptsRequest.promise)
			.mockResolvedValueOnce(noAttempts);
		mocks.getReadiness
			.mockReturnValueOnce(readinessRequest.promise)
			.mockResolvedValueOnce(ready);
		const container = await render({ seedStatus: false });
		const start = () => button(container, "Set up task");
		const retry = () => button(container, "Try again");
		const loading = () => container.querySelector('[role="status"]');

		expect(start()?.disabled).toBe(true);
		expect(loading()).not.toBeNull();
		expect(mocks.getReadiness).not.toHaveBeenCalled();

		await act(async () => attemptsRequest.reject(new Error("Attempts failed")));
		await vi.waitFor(() => expect(retry()).toBeDefined());
		expect(start()?.disabled).toBe(true);
		await act(async () => retry()?.click());
		await vi.waitFor(() => expect(start()?.disabled).toBe(false));
		expect(loading()).not.toBeNull();
		expect(retry()).toBeUndefined();

		await act(async () =>
			readinessRequest.reject(new Error("Readiness failed")),
		);
		await vi.waitFor(() => expect(retry()).toBeDefined());
		expect(loading()).toBeNull();
		await act(async () => retry()?.click());
		await vi.waitFor(() => expect(retry()).toBeUndefined());
		expect(mocks.getReadiness).toHaveBeenCalledTimes(2);
		expect(mocks.listAttempts).toHaveBeenCalledTimes(2);
	});
});
