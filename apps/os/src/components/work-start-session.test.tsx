import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import type { PanelState } from "@/lib/desktop-shell";
import {
	myWorkspacesDirectoryQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { dispatcherHealthQueryOptions } from "@/lib/query-options/work-operations";
import { WorkExecutorChoice } from "./work-executor-choice";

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
	organizations = [] as unknown[],
} = {}) {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, retryOnMount: false, staleTime: Infinity },
		},
	});
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "owner",
	} as never);
	client.setQueryData(
		myWorkspacesDirectoryQueryOptions({ limit: 100, offset: 0 }).queryKey,
		{ data: organizations } as never,
	);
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
		metadata: { executor: "claude-code", laneDispatch: { state: "ready" } },
	} as unknown as WorkItem;
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkExecutorChoice item={item} />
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

describe("Start session", () => {
	it("says that no computer can pick the task up instead of ready to start", async () => {
		const container = await render({ noComputers: true });
		const note = "No computer that runs Claude Code is online";
		expect(container.textContent).toContain(note);
		await act(async () => button(container, "Start session")?.click());
		expect(container.textContent).toContain(note);
		expect(container.textContent).not.toContain("Ready to start.");
	});

	it.each([undefined, "org_another"])(
		"offers a waiting task to this Mac's agent only for its own organization (%s)",
		async (organization) => {
			const setup = vi.fn(async () => {});
			const tool = {
				id: "claude",
				name: "Claude Code",
				executor: "claude-code",
				found: "found",
				tedix: "missing",
				account: "signed-out",
				enabled: true,
			};
			vi.stubGlobal("tedixShell", {
				onState: () => {},
				setup,
				state: async () =>
					({
						app: {},
						status: { runners: [] },
						setup: {
							app: { state: "in", email: "" },
							organization,
							steps: {},
							tools: [
								tool,
								{ ...tool, id: "codex", name: "Codex", executor: "codex" },
							],
						},
					}) as unknown as PanelState,
			});
			const container = await render({
				noComputers: true,
				organizations: [
					{
						org: {
							organizationId: "1",
							slug: "example",
							name: "Example",
							descopeTenantId: "org_example",
						},
					},
				],
			});
			const run = button(container, "Run tasks on this Mac with Claude Code");
			expect(container.textContent).not.toContain("with Codex");
			if (organization) {
				expect(run).toBeUndefined();
				expect(container.textContent).toContain("another organization");
				return;
			}
			await act(async () => run?.click());
			expect(setup).toHaveBeenCalledWith("run-tasks", "claude");
		},
	);

	it("queues the assigned host with the edited brief on the current version", async () => {
		mocks.updateSpecification.mockResolvedValue({});
		const container = await render();
		await act(async () => button(container, "Start session")?.click());
		const brief = container.querySelector<HTMLTextAreaElement>(
			"textarea[aria-label='Brief']",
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
		await act(async () =>
			button(container, "Start Claude Code session")?.click(),
		);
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
		const start = () => button(container, "Start session");
		const retry = () => button(container, "Retry");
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
