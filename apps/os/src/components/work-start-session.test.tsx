import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkItem } from "@tedix/api-contract/schemas/work-item-record";
import type { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import type * as z from "zod";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { osQuery } from "@/lib/os-query-options";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import { workItemReadinessQueryOptions } from "@/lib/query-options/work";
import { WorkExecutorChoice } from "./work-dispatch-app";

const mocks = vi.hoisted(() => ({ update: vi.fn() }));
vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	// The oRPC client is a proxy, so replace Work procedures without spreading
	// it; reads other than seeded cache entries stay pending, never on the network.
	const workItems = new Proxy(actual.osApi.workItems, {
		get: (_target, key) =>
			key === "updateSpecification"
				? mocks.update
				: () => new Promise(() => {}),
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
afterEach(async () => {
	await cleanup?.();
	cleanup = undefined;
	mocks.update.mockReset();
});

async function render() {
	const client = new QueryClient({
		defaultOptions: {
			queries: { retry: false, retryOnMount: false, staleTime: Infinity },
		},
	});
	client.setQueryData(userProfileQueryOptions().queryKey, {
		id: "owner",
	} as never);
	client.setQueryData(
		osQuery.workItems.listAttempts.queryOptions({ input: { id, limit: 1 } })
			.queryKey,
		{ data: [], nextCursor: null } as never,
	);
	client.setQueryData(workItemReadinessQueryOptions(id).queryKey, ready);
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

async function open(container: HTMLElement) {
	await act(async () => button(container, "Start session")?.click());
}

describe("Start session", () => {
	it("queues the chosen host with the edited brief on the current version", async () => {
		mocks.update.mockResolvedValue({});
		const container = await render();
		await open(container);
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
		expect(mocks.update).toHaveBeenCalledWith({
			id,
			expectedWorkItemVersion: 3,
			executorReference: { type: "external_agent", id: "claude-code" },
			laneDispatch: { state: "ready" },
			description: "Ship it and attach the proof.",
		});
	});
});
